# Campaign 4 Implementation Plan

## Pre-Start Checks

- [x] `prd.md`, `design.md`, and `implement.md` authored and aligned with user decisions (49 -> 0 soft warnings, universal task-first + artifact-first parity, native `workflow.md` Fast-Track/Full-Track + slimmed Phase Index).
- [ ] `implement.jsonl` and `check.jsonl` populated with curated entries and passing `python3 ./.trellis/scripts/task.py validate 12-31-opt-04-workflow-spec-slimming`.
- [ ] User explicitly approves the Final Planning Summary before running `python3 ./.trellis/scripts/task.py start 12-31-opt-04-workflow-spec-slimming` in the main session.

---

## Ordered Execution Checklist

### Batch 1 — Hook & Git Hot-Path Optimization

- [ ] Edit `packages/cli/src/templates/trellis/scripts/common/git.py`: add `O(1)` `.git`-directory fast path to `main_worktree_root()` when `GIT_DIR` and `GIT_WORK_TREE` are unset; mirror byte-for-byte to `.trellis/scripts/common/git.py`.
- [ ] Add pre-import non-blocking raw-stdin lexical fast exits (POSIX `select` timeout; Windows/non-selectable fallback to `_rt.load_hook_input()`) in:
  - `packages/cli/src/templates/shared-hooks/guard-workflow-write.py`
  - `packages/cli/src/templates/shared-hooks/inject-shell-session-context.py` (preserving Cursor `beforeShellExecution` `{"permission": "allow"}`)
  - `packages/cli/src/templates/shared-hooks/inject-subagent-context.py` (covering exact `AGENTS_ALL` members, `swarm`, and `SubagentStart`)
- [ ] Reorder `packages/cli/src/templates/shared-hooks/inject-workflow-state.py` so Antigravity dedup marker check (`userTurnStep`, `lastUserInputHash`, `stateFingerprint`) runs before `_read_trellis_config()` / `common.paths` / `common.antigravity` imports on repeat turns.
- [ ] Update `packages/cli/src/templates/shared-hooks/session-start.py`: collapse `_format_git_state()` to a single `git status --porcelain=v1 -b` call (with detached/unborn handling) and run git state + `_resolve_update_hint` concurrently via `ThreadPoolExecutor(max_workers=2)` only when no update marker exists.
- [ ] Validate `python3 -m py_compile` and targeted tests before syncing dogfood hook dirs (`.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, `.codex/hooks/` excl. Codex `session-start.py`).
- [ ] Add tests covering `main_worktree_root` fast path (regular checkout, linked worktree, subdir of linked worktree, bare repo, `GIT_DIR` override), single-git status parsing (clean, dirty, detached, unborn), and hook fast-exit parity.

### Batch 2 — Antigravity Blockers & 3-Way Context Injection Parity

- [ ] Update `packages/cli/src/templates/shared-hooks/inject-subagent-context.py`: materialize `prd.md` -> `design.md` -> `implement.md` ahead of JSONL entries in `_build_role_context_blocks()`, and reorder `build_implement_prompt`, `build_check_prompt`, `build_finish_prompt` so `## Your Task` / `## Workflow` / `## Important Constraints` (plus `audit_section`) precede `## Your Context`; keep `<!-- trellis-hook-injected -->` on line 1; mirror to dogfood hook dirs after `py_compile`.
- [ ] Update `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt`: materialize artifacts ahead of JSONL entries in `buildContext()` and put `## Delegated Task` ahead of `ctx` in `buildPrompt()` (keeping `<!-- trellis-hook-injected -->` present); check and sync `.pi/extensions/trellis/index.ts` if tracked.
- [ ] Update `packages/cli/src/templates/opencode/plugins/inject-subagent-context.js`: materialize artifacts ahead of JSONL entries in `getImplementContext` / `getCheckContext` and reorder prompt builders task-first.
- [ ] Verify `packages/cli/src/templates/omp/extensions/trellis/index.ts.txt` artifact/prompt ordering parity.
- [ ] Update `packages/cli/src/templates/antigravity/agents/trellis-{implement,check,research}.md` with explicit `tools:` allowlists (`read_file`, `edit_file`, `write_file`, `run_command`; plus `search_web` for `trellis-research`) and `mainAgent: false` (omit `excludeDefaultComponents`); mirror byte-for-byte to `.agents/agents/`.
- [ ] Update `context-injection-limits.integration.test.ts`, `pi.test.ts`, `opencode.test.ts`, and `platforms.test.ts`.

### Batch 3 — Fast-Track vs Full-Track Workflow Tiers & Phase Index Slimming

- [ ] Add crisp Fast-Track vs Full-Track decision matrix and guardrails to `### Request Triage` in `.trellis/workflow.md`, and slim `## Phase Index` from ~5,840 chars to ~3,000–3,500 chars while preserving all `[workflow-state:*]` required enforcement lines, `[trellis-continuation]`, `[Platform]` blocks, and `W01–W08` invariants.
- [ ] Mirror `.trellis/workflow.md` byte-for-byte to `packages/cli/src/templates/trellis/workflow.md`.
- [ ] Verify `node packages/cli/bin/trellis.js workflow validate --all`, `python3 ./.trellis/scripts/task.py workflow-check`, `regression.test.ts`, and `session-start.py` payload size (`<= 5.5 KB`).

### Batch 4 — Executable Contract Suite & Spec Slimming (49 -> 0)

- [ ] Create `packages/cli/test/contracts/spec-invariants.test.ts` enforcing: dogfood script twin parity, shared-hooks dogfood parity, `workflow.md` twin parity, Antigravity agent frontmatter contract, `CLAUDE_PROJECT_DIR` last in `env_map`, structured-file dispatch table parity, and `spec-check --drift` zero-issue health.
- [ ] Slim/split all 49 soft-oversized `.trellis/spec/**/*.md` files in 5 logical batches:
  1. `.trellis/spec/cli/backend/*.md` (12 files incl. `index.md`)
  2. `.trellis/spec/cli/backend/platform-integration/*.md` (10 files, incl. updating `artifacts-and-limits.md` for artifact-first & task-first ordering)
  3. `.trellis/spec/cli/backend/script-conventions/*.md` (7 files)
  4. `.trellis/spec/cli/backend/{commands-channel,commands-mem,commands-update,quality-guidelines,configurator-shared}/*.md` (14 files)
  5. `.trellis/spec/cli/unit-test/conventions.md`, `.trellis/spec/guides/*.md`, `.trellis/spec/docs-site/docs/*.md` (6 files)
- [ ] Index every newly split sub-spec in its owning `index.md` and run `python3 ./.trellis/scripts/task.py spec-check --drift` until `0 hard, 0 drift, 0 soft`.

### Batch 5 — Final Verification, Benchmarks & Phase 2.2 Gate

- [ ] Run full validation commands below and record before/after hook latency + `session-start.py` byte counts.
- [ ] Dispatch full-scope `trellis-check` (`Pass: final`, `Deep audit: required`) and run `code-review-expert` Headless audit before Phase 3.3 / 3.4.

---

## Validation Commands

```bash
diff -rq -x __pycache__ -x '*.pyc' .trellis/scripts packages/cli/src/templates/trellis/scripts
diff -u .trellis/workflow.md packages/cli/src/templates/trellis/workflow.md
python3 ./.trellis/scripts/task.py spec-check --drift
python3 ./.trellis/scripts/task.py workflow-check && node packages/cli/bin/trellis.js workflow validate --all
pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test
uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python
node packages/cli/bin/trellis.js --version
```

Plus the reproducible Python hook latency & `session-start.py` payload benchmark covering all 5 shared hooks (`session-start.py`, `inject-workflow-state.py` `inv=0` and `inv=3`, `guard-workflow-write.py`, `inject-shell-session-context.py`, `inject-subagent-context.py`).

---

## Risky Files & Rollback Points

- **Live dogfood hooks (`.agents/hooks/*.py`)**: always run `py_compile` + unit tests before mirroring into `.agents/hooks/` so this session's live hooks never break mid-run.
- **Kiro non-closing stdin**: pre-import fast exits MUST use non-blocking `select.select` on POSIX, never bare `sys.stdin.read()`.
- **Cursor `beforeShellExecution`**: `inject-shell-session-context.py` fast-exit MUST emit `{"permission": "allow"}` when top-level `"command"` key is present.
- **Campaign 3 AST zero-duplicate invariant (`shared-hooks.test.ts`)**: never introduce duplicate top-level helper `def` names across the 5 hook files.
- **`workflow.md` invariants (`regression.test.ts` + `workflow_check.py`)**: preserve every `[required · once]` <-> `[workflow-state:*]` enforcement line and `W01–W08` contract.
- **Antigravity `tools:` hang risk**: allow strictly verified tool names (`read_file`, `edit_file`, `write_file`, `run_command`, `search_web`).
- **Rollback**: Revert cleanly per workstream commit on `feat/personal-agy-pi-cursor` in `Trellis` (no `trellis-hud`, `docs-site` submodule, or wire-protocol changes).
