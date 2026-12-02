# Implementation Plan: Workflow-Owned Continuation Contract & Multi-Workflow Closure

## Pre-Start Checks
- [ ] User has reviewed and explicitly approved the final planning summary (`prd.md`, `design.md`, `implement.md`).
- [ ] `implement.jsonl` and `check.jsonl` curated and verified via `python3 ./.trellis/scripts/task.py validate 12-02-workflow-continuation-closure`.
- [ ] Run `python3 ./.trellis/scripts/task.py start 12-02-workflow-continuation-closure` **in the main session** only after approval.

---

## Ordered Implementation Checklist

### Slice 1: `[trellis-continuation]` Extractor, Stripping & Built-in Workflows (REQ-1)
1. Implement `ContinuationContractError`, `extract_continuation()`, and `get_continuation()` in `packages/cli/src/templates/trellis/scripts/common/workflow_phase.py`; also strip `[trellis-continuation]` blocks in `get_phase_index()`.
2. Wire `--mode continuation` into `packages/cli/src/templates/trellis/scripts/common/git_context.py` (supports optional `--platform`; exits 2 with `invalid_continuation_contract (<path>): <reason>` on error).
3. Author `[trellis-continuation]` blocks in:
   - `packages/cli/src/templates/trellis/workflow.md` (also add main-session-only `task.py start` rule in `#### 1.4`)
   - `marketplace/workflows/native/workflow.md` (byte-identical mirror of bundled native)
   - `marketplace/workflows/tdd/workflow.md`
   - `marketplace/workflows/channel-driven-subagent-dispatch/workflow.md`
   - `.trellis/workflow.md` (dogfood sync)
4. Strip `[trellis-continuation]` blocks in SessionStart hooks (`shared-hooks/session-start.py`, `codex/hooks/session-start.py`, `copilot/hooks/session-start.py`, `opencode/lib/session-utils.js`).

### Slice 2: Workflow-Neutral Thin Entries & `trellis-meta` Docs (REQ-2)
1. Rewrite `packages/cli/src/templates/common/commands/continue.md` into a workflow-neutral thin entry (`get_context.py` → `no_current_task` guard → `get_context.py --mode continuation --platform {{CLI_FLAG}}`).
2. Rewrite `packages/cli/src/templates/common/commands/start.md` and `packages/cli/src/templates/copilot/prompts/start.prompt.md` to delegate active-task continuation to `--mode continuation` and remove hardcoded `.trellis/workflow.md` / `step 2.1` routing.
3. Update `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/customize-local/change-workflow.md` to reflect `[trellis-continuation]` ownership (no longer editing platform `continue.md` route tables).
4. Sync dogfood command/skill projections (`.claude/commands/trellis/continue.md`, `.cursor/commands/trellis-continue.md`, `.agents/skills/trellis-continue/SKILL.md`, `.agents/skills/trellis-start/SKILL.md`).

### Slice 3: `get_context.py` Shell-Ticket Bridge & Multi-Workflow Observability (REQ-3, REQ-4)
1. Extend `packages/cli/src/templates/shared-hooks/inject-shell-session-context.py` to recognize `get_context.py` invocations and emit short-lived runtime tickets.
2. Extend `packages/cli/src/templates/trellis/scripts/common/active_task.py` (`_pending_ticket_matches_args`) to consume matching `get_context.py` tickets while preserving TTL, repo containment, and single-context-key uniqueness.
3. Replace hardcoded `Full guide: .trellis/workflow.md.` with dynamic repo-relative resolved workflow path in:
   - `packages/cli/src/templates/shared-hooks/session-start.py`
   - `packages/cli/src/templates/codex/hooks/session-start.py`
   - `packages/cli/src/templates/copilot/hooks/session-start.py`
   - `packages/cli/src/templates/opencode/lib/session-utils.js` (also unify multi-workflow resolution with `inject-workflow-state.js`).
4. Add resolved workflow relative path to `packages/cli/src/templates/trellis/scripts/common/session_context.py` (text and `--json` output).

### Slice 4: Sub-Agent `task.py start` Guardrails (REQ-5)
1. Update `packages/cli/src/templates/shared-hooks/inject-subagent-context.py`:
   - Enable `fallback_requires_missing_identity=True` for `AGENT_IMPLEMENT` and `AGENT_CHECK`.
   - Emit soft-guard warning banner when parent has explicit identity with no bound task, or when bound task's `task.json.status == "planning"` (preserving `_exit_noop()` on path containment errors and identity-less fallback).
2. Update Forbidden Operations + workflow context line across all 18 platform `trellis-implement` templates, platform `trellis-check` templates (where applicable), and `packages/cli/src/templates/trellis/agents/{implement,check}.md`.

### Slice 5: Dogfood Parity Sync & Comprehensive Verification
1. Mirror every edited template script/hook to its dogfood twin:
   - `packages/cli/src/templates/trellis/scripts/**` → `.trellis/scripts/**`
   - `packages/cli/src/templates/shared-hooks/*.py` → `.claude/hooks/`, `.cursor/hooks/`, `.codex/hooks/`
   - `packages/cli/src/templates/codex/hooks/session-start.py` → `.codex/hooks/session-start.py`
   - `packages/cli/src/templates/trellis/workflow.md` → `marketplace/workflows/native/workflow.md` & `.trellis/workflow.md`
2. Add/update unit and integration tests covering AC-1 through AC-9:
   - `packages/cli/test/scripts/workflow-selection.integration.test.ts` (extend with `--mode continuation` validation matrix, `get_context.py` shell-ticket bridge, dynamic `Full guide:`, and `get_context.py` workflow output)
   - `packages/cli/test/templates/trellis.test.ts` (verify native/tdd/channel-driven continuation blocks & thin `start.md` / `continue.md` invariants)
   - `packages/cli/test/templates/research-prompt.test.ts` or new sub-agent guard test (verify unbound parent identity no-borrow + soft-guard warning on unbound / `planning` status + containment `_exit_noop`)
   - OpenCode `session-utils.js` multi-workflow & continuation-strip test
   - Check and update any existing tests asserting literal `Full guide: .trellis/workflow.md` or old `continue.md` route rows.

---

## Validation Commands

```bash
# Typecheck and lint
pnpm --filter @mindfoldhq/trellis typecheck
pnpm lint

# Targeted test suites
pnpm --filter @mindfoldhq/trellis test -- test/scripts/workflow-selection.integration.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/templates/trellis.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/templates/research-prompt.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/templates/antigravity.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/commands/workflow.integration.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/configurators/platforms.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/registry-invariants.test.ts
pnpm --filter @mindfoldhq/trellis test -- test/regression.test.ts

# Smoke check dogfood CLI directly
python3 ./.trellis/scripts/get_context.py
python3 ./.trellis/scripts/get_context.py --mode phase
python3 ./.trellis/scripts/get_context.py --mode continuation --platform cursor
```

## Risky Files & Rollback Points

| Risk area | Why it's sensitive | Mitigation |
|---|---|---|
| `packages/cli/test/regression.test.ts` | Large suite with byte-parity assertions (`.trellis/scripts`), `[strip-breadcrumb]` regex parity, and `workflow-v2` phase output checks | Keep `[workflow-state:*]` regex untouched; strip `[trellis-continuation]` in a separate pass; mirror all `.trellis/scripts` edits byte-for-byte |
| `inject-subagent-context.py` | Existing `research-prompt.test.ts` asserts empty stdout on invalid/outside-repo pointers and dogfood parity across `.claude/.cursor/.codex` | Only emit soft-guard banner when `task_dir is None` with explicit parent identity or `status == "planning"`; never alter containment `_exit_noop()` |
| `inject-shell-session-context.py` + `active_task.py` | Shared across 8+ platforms (`antigravity.test.ts`, cursor, gemini, etc.) | Keep existing `task.py` ticket shape intact; only append matching support for `get_context.py` |
| 18 platform `trellis-implement` / `trellis-check` templates | Includes JSON (`kiro`), TOML (`codex`), and Markdown formats | Edit format-specifically and verify with `platforms.test.ts` + `registry-invariants.test.ts` |
