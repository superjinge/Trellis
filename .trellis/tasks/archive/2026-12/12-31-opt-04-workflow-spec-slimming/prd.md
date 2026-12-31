# Campaign 4: Workflow, Spec & Hook Burden Reduction

## Goal

Complete Campaign 4 of parent roadmap `12-31-trellis-hud-workflow-optimization` inside `Trellis`: eliminate all 49 `.trellis/spec/` soft-ceiling warnings (`> 9,400 chars`), cut high-frequency hook and `SessionStart` latency/payload, resolve both Campaign 1 Antigravity dogfooding blockers (subagent prompt tail-truncation and missing write/command tools), and codify Fast-Track vs Full-Track workflow tiers in native `workflow.md`.

## Task Contract

- **Blocked by**: `12-31-opt-03-dedup-and-deepening` (completed & archived at `8241e390` / `cfbf2baa`).
- **Owned Files / Boundary (`Trellis` only)**:
  - `.trellis/spec/**` (all 49 soft-oversized files across `cli/`, `guides/`, and main-repo `docs-site/docs/`, plus owning `index.md` files where split)
  - `packages/cli/test/contracts/spec-invariants.test.ts` (executable contract tests migrated from mechanical prose rules)
  - `packages/cli/src/templates/trellis/scripts/common/git.py` & `.trellis/scripts/common/git.py`
  - `packages/cli/src/templates/shared-hooks/{_hook_runtime.py,guard-workflow-write.py,inject-shell-session-context.py,inject-subagent-context.py,inject-workflow-state.py,session-start.py}` & dogfood mirrors (`.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, `.codex/hooks/` excluding Codex `session-start.py`)
  - `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt` (and `.pi/extensions/trellis/index.ts` if present/tracked), `packages/cli/src/templates/opencode/plugins/inject-subagent-context.js`, plus parity verification of `packages/cli/src/templates/omp/extensions/trellis/index.ts.txt`
  - `packages/cli/src/templates/antigravity/agents/trellis-{implement,check,research}.md` & `.agents/agents/trellis-{implement,check,research}.md`
  - `.trellis/workflow.md` & `packages/cli/src/templates/trellis/workflow.md`
  - Affected test suites (`context-injection-limits.integration.test.ts`, `pi.test.ts`, `opencode.test.ts`, `shared-hooks.test.ts`, `regression.test.ts`, `platforms.test.ts`, `workflow-hooks-guardrails.test.ts`, plus new git fast-path / hook fast-exit tests)
- **Interfaces — Produces**:
  - `0` soft-oversized specs across `.trellis/spec/` plus executable contract test suite `packages/cli/test/contracts/spec-invariants.test.ts`.
  - `O(1)` `.git`-directory fast path in `common/git.py:main_worktree_root()`, pre-import fast-exit guards in the 3 `PreToolUse` shared hooks, marker-first Antigravity repeat-turn fast exit in `inject-workflow-state.py`, and single-git + concurrent update-hint path in `session-start.py`.
  - Task-first prompt ordering (`## Your Task` / `## Workflow` / `## Important Constraints` ahead of `## Your Context`) and artifact-first context budgeting (`prd.md` -> `design.md` -> `implement.md` ahead of JSONL specs) across Python, Pi, and OpenCode.
  - Explicit `tools:` allowlist and `mainAgent: false` frontmatter on Antigravity `trellis-{implement,check,research}.md` definitions.
  - Formalized Fast-Track vs Full-Track decision table and slimmed `## Phase Index` in native `.trellis/workflow.md` (and CLI template).
- **Interfaces — Consumes**:
  - Campaign 1 CLI lazy-loading invariant (`--version < 90ms`).
  - Campaign 2 property tests (`fast-check` + `hypothesis`) and golden fixtures (`contracts/golden/*.json`).
  - Campaign 3 consolidated `shared-hooks/_hook_runtime.py` and AST zero-duplicate invariant (`packages/cli/test/templates/shared-hooks.test.ts`).
- **Observable Verification**:
  - `python3 ./.trellis/scripts/task.py spec-check --drift` -> `0 hard, 0 drift, 0 soft` (`✓ All spec health and drift checks passed`).
  - `node packages/cli/bin/trellis.js workflow validate --all` and `python3 ./.trellis/scripts/task.py workflow-check` -> 0 errors.
  - Reproducible hook latency and `session-start.py` payload benchmark comparing before vs after across all 5 hooks.
  - `pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test`, `uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python`, and `node packages/cli/bin/trellis.js --version`.

## Confirmed Baseline Evidence

- **Spec health baseline (`task.py spec-check --drift`)**: 74 files / 18,946 lines / 963.7 KB — `0 hard, 0 drift, 49 soft` (> 9,400 chars): 46 files in `cli/` and `guides/`, plus 3 files in main-repo `.trellis/spec/docs-site/docs/`. Size histogram: 7 in 9.4–12K, 16 in 12–16K, 12 in 16–20K, 14 in 20–26K.
- **Hook cold-start and runtime baseline**:
  - Bare Python interpreter floor: `24.8ms` (`python3 -c pass`); `import json,os,re,sys,pathlib`: `32.4ms`.
  - Non-target `PreToolUse`: `guard-workflow-write.py` `41.3ms`, `inject-shell-session-context.py` `40.5ms`, `inject-subagent-context.py` `47.7ms`.
  - `inject-workflow-state.py`: `95–105ms` (`inv=0`, `52ms` spent in `common/git.py:main_worktree_root()` spawning 2x `git`); `57.9ms` (`inv=3` Antigravity repeat turn, because config parsing and `common.paths`/`common.antigravity` imports run before checking the dedup marker).
  - `session-start.py`: `187–276ms` / `8,053 bytes` (`232ms` / 84% in 3 serial subprocesses: 2x `git` + `trellis --version`; `<trellis-workflow>` Phase Index accounts for `5,840 chars` / 73% of total payload).
- **Antigravity dogfooding blockers**:
  - **Prompt tail-truncation**: `packages/cli/src/templates/shared-hooks/inject-subagent-context.py:1088-1350` materializes JSONL specs before task artifacts and emits `{context}` before `## Your Task ({original_prompt})`, causing Antigravity truncation (`<truncated 88758 bytes>`) to drop `Active task:`, dispatch instructions, and task artifacts.
  - **Missing write/command tools**: `packages/cli/src/templates/antigravity/agents/trellis-{implement,check,research}.md` omit `tools:` (falling back to read-only defaults) and omit `mainAgent: false`; official Antigravity docs (`https://antigravity.google/docs/subagents.md`) document YAML `tools:` (`read_file`, `edit_file`, `write_file`, `run_command`, `search_web`), `mainAgent: false`, and warn that unmapped/misspelled tool names hang subagent execution.

## Acceptance Criteria

- **AC-1 (Spec Slimming & Executable Checks — 49 -> 0)**:
  - Every `.trellis/spec/**/*.md` file (all 49 currently > 9,400 chars, including the 3 main-repo `.trellis/spec/docs-site/docs/` files) is `<= 9,400 chars`.
  - `python3 ./.trellis/scripts/task.py spec-check --drift` passes with `0 hard, 0 drift, 0 soft`.
  - Mechanically verifiable prose rules are migrated to `packages/cli/test/contracts/spec-invariants.test.ts` (dogfood script twin sync, shared-hooks dogfood sync, `workflow.md` template sync, Antigravity agent frontmatter contract, `CLAUDE_PROJECT_DIR` last in `env_map`, structured-file dispatch table parity, and `spec-check --drift` zero-issue verification).
  - All split sub-specs are indexed in their owning `index.md` with zero orphans, broken links, or dead code refs.
- **AC-2 (Hook Fast Exits & `SessionStart` Latency/Payload)**:
  - `common/git.py:main_worktree_root()` returns `None` in `O(1)` when `GIT_DIR`/`GIT_WORK_TREE` are unset and `(repo_root / ".git").is_dir()`, with tests covering regular checkout, linked worktree, subdirectory of linked worktree, bare repo, and `GIT_DIR` override.
  - Pre-import fast-exit guards in `guard-workflow-write.py`, `inject-shell-session-context.py`, and `inject-subagent-context.py` skip `_hook_runtime` and heavy imports on non-target invocations while preserving Kiro non-closing stdin safety (POSIX `select` timeout), `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1`, Antigravity `{"decision": "ask"}` fail-open semantics, Cursor `beforeShellExecution` `{"permission": "allow"}`, and Campaign 3's AST zero-duplicate invariant.
  - `inject-workflow-state.py` checks Antigravity dedup marker (`userTurnStep`, `lastUserInputHash`, `stateFingerprint`) before `_read_trellis_config()` / `common.paths` / `common.antigravity` imports on repeat turns, reducing `inv=0` median from ~105ms to `<= 55ms` and `inv=3` repeat median from ~58ms to `<= 42ms`.
  - `session-start.py` collapses `_format_git_state()` from 2 `git` subprocesses to 1 (`git status --porcelain=v1 -b` with detached/unborn fallback) and runs git state + `_resolve_update_hint` concurrently when no update marker exists, cutting `session-start.py` latency by `>= 35%` and total payload from 8.0 KB to `<= 5.5 KB` while preserving 100% of `session-start-budget.md` contracts (`FIRST_REPLY_NOTICE` byte-identity, update-hint rider, marker semantics).
- **AC-3 (Antigravity Subagent Prompt Ordering, 3-Way Context Parity & Tool Permissions)**:
  - Prompt builders in Python (`build_implement_prompt`, `build_check_prompt`, `build_finish_prompt`), Pi (`buildPrompt`), and OpenCode (`buildImplementPrompt` / `buildCheckPrompt` / `buildFinishPrompt`) place `## Your Task` / `## Delegated Task`, `## Workflow`, and `## Important Constraints` ahead of `## Your Context`.
  - Context budget materialization across Python (`_build_role_context_blocks`), Pi (`buildContext`), and OpenCode (`getImplementContext` / `getCheckContext`) materializes `prd.md` -> `design.md` -> `implement.md` **before** JSONL spec entries under shared `max_total_bytes` (so oversized specs degrade to index lines before task artifacts ever degrade).
  - `artifacts-and-limits.md` and cross-platform tests (`context-injection-limits.integration.test.ts`, `pi.test.ts`, `opencode.test.ts`, plus OMP parity verification) are updated and passing.
  - `packages/cli/src/templates/antigravity/agents/trellis-{implement,check,research}.md` (mirrored to `.agents/agents/`) explicitly declare `tools:` (`read_file`, `edit_file`, `write_file`, `run_command`; plus `search_web` for `trellis-research`) and `mainAgent: false`, leaving `excludeDefaultComponents` unset/false so `send_message` remains auto-provisioned.
- **AC-4 (Fast-Track vs Full-Track Workflow Tiers & Phase Index Slimming)**:
  - Native `.trellis/workflow.md` (mirrored byte-for-byte to `packages/cli/src/templates/trellis/workflow.md`) documents a crisp **Fast-Track vs Full-Track** decision matrix and guardrails in `### Request Triage` (no extra `.trellis/workflows/fast-track.md` file).
  - `## Phase Index` shrinks from ~5,840 chars to ~3,000–3,500 chars while preserving all `[workflow-state:*]` tags, `[trellis-continuation]`, `[Platform]` blocks, and `[required · once]` sync invariants (`trellis workflow validate --all`, `task.py workflow-check`, and `regression.test.ts` all pass).
- **AC-5 (Full Safety-Net & Dogfood Mirror Parity)**:
  - Byte-parity across all dogfood twins (`.trellis/scripts/`, `.trellis/workflow.md`, `.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, `.codex/hooks/` excl. Codex `session-start.py`, `.agents/agents/`, and `.pi/extensions/trellis/index.ts` if tracked).
  - Full build, lint, typecheck, `lint:py`, Vitest, Hypothesis, `spec-check --drift`, `workflow validate --all`, and CLI `--version < 90ms` all pass with 0 errors.

## Constraints & Out of Scope

- `Trellis` repository only (`trellis-hud` remains untouched).
- Do not modify the `docs-site/` git submodule (only `.trellis/spec/docs-site/docs/` inside the main repo).
- Leave other developers' 12 open tasks (`taosu`, `wumengye`), `.idea/`, and `pi-agy-workflow-review.md` untouched.
- Keep `python3` in `hooks.json` (no `python3 -S` or native binary rewrite).
- Preserve PEP 604 `from __future__ import annotations` and Python 3.9 runtime safety (no runtime `isinstance(x, A | B)`).
