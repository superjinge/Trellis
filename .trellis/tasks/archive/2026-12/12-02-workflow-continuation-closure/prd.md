# Workflow-Owned Continuation Contract & Multi-Workflow Closure

## Goal

Eliminate cross-platform workflow drift when projects use custom workflows (such as `review-first`, `tdd`, or `channel-driven-subagent-dispatch`) on Cursor, Antigravity, Pi, Claude Code, Codex, OpenCode, and other platforms by:
1. Making the active workflow file the sole authority for `/trellis:start` and `/trellis:continue` resumption via a deterministic `[trellis-continuation]` contract (aligning with upstream Issue [#621](https://github.com/mindfold-ai/Trellis/issues/621)).
2. Extending the pre-shell session-identity ticket bridge to `get_context.py` so default context, `--mode phase`, and `--mode continuation` honor session-bound active tasks and per-task workflow pins.
3. Closing remaining `.trellis/workflow.md` hardcoding across SessionStart hooks, OpenCode, and `get_context.py` output.
4. Preventing sub-agents (`trellis-implement` / `trellis-check`) from hijacking session task binding by running `task.py start` in child sessions.

## Background & Root-Cause Evidence

Investigation of custom `review-first` workflow drift on Cursor/Grok (where `/continue` routed directly to `2.2 Check`, skipping `2.2a code-review-expert`) surfaced four interacting defects in the codebase:

- **R1 — Hardcoded native routing in canonical entries (all platforms):**
  - `packages/cli/src/templates/common/commands/continue.md` (L3, L32, L36, L56) hardcodes `.trellis/workflow.md` and `status=in_progress + implementation done, not yet checked → **2.2**`.
  - `packages/cli/src/templates/common/commands/start.md` (L23, L41, L59) and `packages/cli/src/templates/copilot/prompts/start.prompt.md` (L27, L45, L63) hardcode `.trellis/workflow.md` and `in_progress → Phase 2 step 2.1`.
  - `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/customize-local/change-workflow.md` (L46-63) instructs workflow authors to edit platform command route tables manually.
- **R2 — Missing shell-ticket bridge for `get_context.py`:**
  - `packages/cli/src/templates/shared-hooks/inject-shell-session-context.py` (L40, L192-210) only issues tickets for `task.py {start, current, finish}`.
  - `packages/cli/src/templates/trellis/scripts/common/active_task.py` (L36, L410-436) only consumes tickets when `sys.argv[0]` is `task.py`.
  - `packages/cli/src/templates/trellis/scripts/common/workflow_phase.py` (L29-30) resolves workflow via `workflow_selection.resolve_workflow_md(get_repo_root())`, silently losing per-task `task.json.workflow` pins and session-bound active tasks whenever the host relies on shell tickets (Cursor, Antigravity, Gemini, Qoder, CodeBuddy, Droid, Trae, ZCode).
- **R3 — Sub-agent `task.py start` hijacks session binding:**
  - When a main session delegates `task.py start` to `trellis-implement`, the child session writes its own session pointer while the parent session remains `no_task` permanently, disabling main-session `in_progress` breadcrumbs across all platforms.
  - All 18 platform `trellis-implement` templates (e.g. `packages/cli/src/templates/cursor/agents/trellis-implement.md` L42-49) and channel runtime `packages/cli/src/templates/trellis/agents/{implement,check}.md` only forbid `git commit/push/merge`, not `task.py create/start/finish/archive`, and still cite `.trellis/workflow.md` directly.
  - `packages/cli/src/templates/shared-hooks/inject-subagent-context.py` (L1270-1279) uses `allow_single_session_fallback=True` without `fallback_requires_missing_identity` for `implement`/`check` (unlike commit `6b2321b4` for `research`), allowing an unbound parent session with explicit identity to silently borrow another window's task pointer.
- **R4 — Multi-workflow hardcoding gaps after `198f7a86`:**
  - `packages/cli/src/templates/shared-hooks/session-start.py` (L849), `codex/hooks/session-start.py` (L483), and `copilot/hooks/session-start.py` (L482) emit `Full guide: .trellis/workflow.md` even after resolving `.trellis/workflows/<id>.md`.
  - `packages/cli/src/templates/opencode/lib/session-utils.js` (L392, L397) reads `.trellis/workflow.md` literally instead of resolving multi-workflow precedence.
  - `packages/cli/src/templates/trellis/scripts/common/session_context.py` does not report the resolved workflow path in default `get_context.py` output.

## Key Decisions (Resolved)

1. **Strict Fail-Closed Continuation Contract (aligned with #621):** `get_context.py --mode continuation` MUST fail closed (`invalid_continuation_contract`, non-zero exit) when `[trellis-continuation]` is missing or structurally invalid, with zero fallback to native/legacy route tables. In-repo built-in workflows (`native`, `marketplace/workflows/native`, `marketplace/workflows/tdd`, `marketplace/workflows/channel-driven-subagent-dispatch`, and dogfood `.trellis/workflow.md`) are all updated with valid `[trellis-continuation]` blocks in this task.
2. **Soft Guard + No Cross-Window Borrowing for Sub-Agents:** `inject-subagent-context.py` disables cross-window single-session fallback when the parent carries an explicit session identity (`fallback_requires_missing_identity=True` for `implement` and `check`), and injects a prominent warning into the sub-agent prompt when the parent has no bound active task or the bound task is still in `planning` — without hard-denying PreToolUse (preserving cross-platform consistency with Codex `SubagentStart` and class-2 pull-based hosts). All platform `trellis-implement` / `trellis-check` agent templates explicitly forbid `task.py create/start/finish/archive`.

## Requirements

### REQ-1: Workflow-Owned Continuation Contract (`[trellis-continuation]`)
- Define marker block `[trellis-continuation]\n<body...>\n[/trellis-continuation]` inside workflow markdown files.
- Add `extract_continuation(workflow_path)` in `common/workflow_phase.py` (synced between `packages/cli/src/templates/trellis/scripts/` and `.trellis/scripts/`) with deterministic validation returning `invalid_continuation_contract` (naming the resolved workflow path and exact structural error reason) on:
  - missing block
  - duplicate blocks (> 1)
  - empty or whitespace-only body
  - unclosed opening tag or orphan closing tag
  - nested `[trellis-continuation]` tags
- Add `get_context.py --mode continuation` (optional `--platform <id>` filtering supported via existing `filter_platform` when platform markers appear inside the block):
  - Resolves workflow via `workflow_selection.resolve_workflow_md(get_repo_root())` (honoring per-task pin → `.developer` → `config.yaml` → global).
  - Prints the extracted block body verbatim on success (exit 0).
  - Prints structured diagnostic mentioning `invalid_continuation_contract`, workflow relative path, and structural reason to stderr and exits non-zero (exit 2) on failure.
  - Pure extraction only: never inspects git history or conversation text, never writes runtime/task state, never falls back to native.
- Strip `[trellis-continuation]...[/trellis-continuation]` blocks in SessionStart overview (`shared-hooks/session-start.py`, `codex/hooks/session-start.py`, `copilot/hooks/session-start.py`, `opencode/lib/session-utils.js`) and `workflow_phase.get_phase_index()` so SessionStart remains compact and non-duplicative.
- Author valid `[trellis-continuation]` blocks in:
  - `packages/cli/src/templates/trellis/workflow.md` (and byte-identical `marketplace/workflows/native/workflow.md` + dogfood `.trellis/workflow.md`)
  - `marketplace/workflows/tdd/workflow.md`
  - `marketplace/workflows/channel-driven-subagent-dispatch/workflow.md`
- Update `[workflow-state:in_progress]` / `[workflow-state:planning]` guidance in native workflow where helpful to stay consistent with continuation ownership without duplicating a second route table.

### REQ-2: Workflow-Neutral Thin Entries (`start`, `continue`, `trellis-meta`)
- Rewrite `packages/cli/src/templates/common/commands/continue.md` so it:
  - Loads session/task facts via `get_context.py`
  - Stops and reports `no_current_task` when no active task is bound to the current session (never picks from `ACTIVE TASKS` inventory)
  - Loads continuation instructions via `get_context.py --mode continuation --platform {{CLI_FLAG}}` when an active task is bound (and stops if `invalid_continuation_contract` is returned)
  - Contains zero workflow-specific status/artifact route rows (`→ **2.2**`, `→ **1.1**`, etc.) and no hardcoded `.trellis/workflow.md` authority claims.
- Rewrite `packages/cli/src/templates/common/commands/start.md` and `packages/cli/src/templates/copilot/prompts/start.prompt.md` so they:
  - Load `get_context.py` + `get_context.py --mode phase`
  - When no active task is bound, run the workflow's initial triage from Phase Index
  - When an active task is bound, delegate to `get_context.py --mode continuation --platform {{CLI_FLAG}}`
  - Remove hardcoded `in_progress → Phase 2 step 2.1` and literal `.trellis/workflow.md` full-guide claims.
- Update `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/customize-local/change-workflow.md` to explain that workflow authors own continuation solely via `[trellis-continuation]` inside their workflow file and no longer edit platform `continue.md` route tables.
- Sync dogfood copies (`.claude/commands/trellis/continue.md`, `.cursor/commands/trellis-continue.md`, `.agents/skills/trellis-continue/SKILL.md`, `.agents/skills/trellis-start/SKILL.md`).

### REQ-3: `get_context.py` Shell-Ticket Bridge
- Extend `packages/cli/src/templates/shared-hooks/inject-shell-session-context.py` (and dogfood `.cursor/hooks/inject-shell-session-context.py`) so pending shell commands invoking `get_context.py` (any mode: default, `--mode phase`, `--mode continuation`, `--mode packages`, `--mode record`) also emit a short-lived runtime ticket under `.trellis/.runtime/shell-tickets/`.
- Extend `packages/cli/src/templates/trellis/scripts/common/active_task.py` (`_pending_ticket_matches_args`) so `get_context.py` consumes matching fresh single-context tickets from the same repo (preserving multi-window ambiguity protection: > 1 distinct context key still degrades safely).

### REQ-4: Multi-Workflow Closure & Observability
- Replace hardcoded `Full guide: .trellis/workflow.md.` in:
  - `packages/cli/src/templates/shared-hooks/session-start.py` (and dogfood `.claude/.cursor` copies)
  - `packages/cli/src/templates/codex/hooks/session-start.py` (and dogfood `.codex` copy)
  - `packages/cli/src/templates/copilot/hooks/session-start.py`
  - `packages/cli/src/templates/opencode/lib/session-utils.js` (also replace hardcoded `ctx.readProjectFile(".trellis/workflow.md")` with multi-workflow resolution matching `inject-workflow-state.js` precedence: per-task pin → `.developer` → `config.yaml` → global).
- Surface the resolved workflow repo-relative path in `get_context.py` default output (both text `Workflow: <rel-path>` and JSON `"workflow": "<rel-path>"`).

### REQ-5: Sub-Agent `task.py start` Guardrails
- Update all 18 platform `trellis-implement` templates (`packages/cli/src/templates/*/agents/trellis-implement.*` and `droid/droids/trellis-implement.md`), all 18 platform `trellis-check` templates (where forbidden operations apply), and channel runtime `packages/cli/src/templates/trellis/agents/{implement,check}.md` to:
  - Explicitly forbid running `task.py create`, `task.py start`, `task.py finish`, and `task.py archive` inside sub-agents (task lifecycle activation belongs strictly to the main session).
  - Replace hardcoded `.trellis/workflow.md` context hints with workflow-agnostic phrasing (active workflow via `get_context.py --mode phase`).
- Update `#### 1.4 Activate task` in native workflow (`workflow.md`) to state explicitly that `task.py start` must run in the main session and must never be delegated to a sub-agent.
- Update `packages/cli/src/templates/shared-hooks/inject-subagent-context.py` (and dogfood `.claude/.cursor/.codex` copies):
  - Apply `fallback_requires_missing_identity=True` for `trellis-implement` and `trellis-check` (matching `trellis-research` from `6b2321b4`) so an explicit unmatched parent identity never silently borrows another window's task pointer.
  - When `subagent_type in (AGENT_IMPLEMENT, AGENT_CHECK)` and either (a) no active task is bound for the parent session, or (b) the bound active task's `task.json.status == "planning"`: prepend a clear soft-guard warning banner to the sub-agent prompt telling it that the main session has not started/activated the task yet, it MUST NOT run `task.py start` itself, and it should stop and report back to the main session to run `task.py start` first. (When `status == "planning"`, still avoid pretending the task is started; keep the warning unmissable.)

## Acceptance Criteria

- [ ] **AC-1 (`--mode continuation` validator & extractor):** Unit and integration tests cover valid, missing, duplicate, empty/whitespace, unclosed, orphan-close, and nested `[trellis-continuation]` blocks; all invalid cases exit non-zero with `invalid_continuation_contract` and resolved workflow path, with no native fallback.
- [ ] **AC-2 (Multi-workflow continuation resolution):** With a custom `.trellis/workflows/<id>.md` selected via per-task pin, `.developer`, or `config.yaml`, `get_context.py --mode continuation` returns that variant's continuation body; switching workflows immediately serves the new variant.
- [ ] **AC-3 (Thin canonical entries):** `common/commands/continue.md`, `common/commands/start.md`, `copilot/prompts/start.prompt.md`, and platform projections contain no hardcoded workflow-specific status/artifact route rows (`→ **2.2**`, etc.) and delegate active-task resume to `get_context.py --mode continuation`. `continue.md` specifies `no_current_task` stop when no active task is bound.
- [ ] **AC-4 (Built-in & marketplace parity):** Bundled native, dogfood `.trellis/workflow.md`, and `marketplace/workflows/native/workflow.md` are byte-identical (native mirror test passes) and all three in-repo marketplace workflows (`native`, `tdd`, `channel-driven-subagent-dispatch`) pass `--mode continuation` validation.
- [ ] **AC-5 (SessionStart & Phase Index cleanliness):** `[trellis-continuation]` blocks are stripped from SessionStart overviews and `get_context.py --mode phase` output; SessionStart outputs dynamic `Full guide: <resolved-rel-path>` on shared, codex, copilot, and opencode hooks.
- [ ] **AC-6 (`get_context.py` shell-ticket bridge):** Integration test simulates `inject-shell-session-context.py` followed by `get_context.py` (default, `--mode phase`, `--mode continuation`) without `TRELLIS_CONTEXT_ID` env var and verifies the session-bound active task and per-task pinned workflow are resolved (and multi-window concurrent tickets still safely degrade).
- [ ] **AC-7 (OpenCode & `get_context.py` observability):** OpenCode `session-utils.js` resolves per-task/personal/team/global workflow precedence and emits dynamic `Full guide:`; `get_context.py` (text and `--json`) includes the resolved workflow relative path.
- [ ] **AC-8 (Sub-agent `task.py start` guardrails):** All platform `trellis-implement` / `trellis-check` templates forbid `task.py create/start/finish/archive`; `inject-subagent-context.py` does not borrow another window's task when parent identity is explicit & unmatched, and emits the soft-guard warning banner when parent has no active task or bound task is in `planning`.
- [ ] **AC-9 (Dogfood parity & CI green):** All dogfood parity tests (`.trellis/scripts`, shared hooks, marketplace native mirror), `pnpm lint`, `pnpm typecheck`, and relevant `pnpm test` suites pass cleanly.

## Out of Scope

- Adding any `current_phase` / workflow stage ledger / checkpoint persistence to `task.json`.
- Enabling `beforeSubmitPrompt` context injection on Cursor (unsupported by Cursor's hook schema).
- Modifying downstream repositories outside Trellis (e.g. `his_v5/.trellis/workflows/review-first.md` will be updated after Trellis ships).
- Hard-blocking (`PreToolUse deny`) sub-agent spawns on unbound sessions.
