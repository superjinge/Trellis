# Child 09: Shared Hooks — In-Process SessionStart & Near-Floor Per-Turn Hook

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `04-python-git-and-session-context-pipeline`
- **Owned Files / Boundary**: `packages/cli/src/templates/shared-hooks/_hook_runtime.py`, `packages/cli/src/templates/shared-hooks/session-start.py`, `packages/cli/src/templates/shared-hooks/inject-workflow-state.py`, `packages/cli/src/templates/shared-hooks/inject-subagent-context.py`, `packages/cli/src/templates/shared-hooks/guard-workflow-write.py`, `packages/cli/src/templates/shared-hooks/inject-shell-session-context.py`, `.claude/hooks/*.py`, `.agents/hooks/*.py`, `.cursor/hooks/*.py`, `.codex/hooks/*.py` (excluding `.codex/hooks/session-start.py`), `packages/cli/test/workflow-hooks-guardrails.test.ts`
- **Interfaces — Produces**:
  - Preserves exact stdin/stdout JSON hook contracts across Claude Code, Codex, Gemini (`BeforeAgent`), Kiro, and Antigravity (`decision: "ask"` / `"force_ask"` / `"deny"`).
- **Interfaces — Consumes**:
  - Contract **C-05** from `04-python-git-and-session-context-pipeline`:
    - `.trellis/scripts/common/git.py`: `def collect_git_status_and_branch(cwd: Path, *, timeout: float = 2.0) -> tuple[bool, str, list[str]]`
    - `.trellis/scripts/common/session_context.py`: `get_context_text(repo_root: Path | None = None) -> str`, `get_context_json(repo_root: Path | None = None) -> dict`, `get_update_hint(repo_root: Path, context_key: str | None = None) -> str | None`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis test test/workflow-hooks-guardrails.test.ts test/contracts/spec-invariants.test.ts`

## Trellis Channel Coordination

- **Worker handle**: `--as 09-shared-hooks-zero-import-fastpath`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-python-hooks --raw`
- **Publish on completion**: post median 5-run before/after timings for all 5 shared hooks to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (`python3 -c pass` cold start floor = `27.27 ms`).
- **Baseline (`E-09`)**:
  - `session-start.py`: `130.04 ms` (spawns nested Python subprocess to run `get_context.py`!).
  - `inject-workflow-state.py` (every user turn): `66.95 ms`.
  - `inject-subagent-context.py`: `67.95 ms`.
  - `guard-workflow-write.py`: `35.09 ms`.
  - `inject-shell-session-context.py`: `31.56 ms`.
- **Target**:
  - `session-start.py`: `< 65 ms` (2x+, zero nested Python spawn).
  - `inject-workflow-state.py`: `< 36 ms` (within ~9 ms of 27.3 ms interpreter floor).
  - `guard-workflow-write.py` / `inject-shell-session-context.py`: stay `< 32 ms` (within ~5 ms of floor).

## Requirements

1. In `session-start.py`, replace `run_script(get_context.py)` nested Python subprocess spawn with direct in-process call to `common.session_context.get_context_text(repo_root)` (falling back to subprocess only when `common.session_context` cannot be imported or returns an incompatible custom script).
2. In `_hook_runtime.py`, defer cold-path imports (`subprocess`, `urllib.parse`, `shlex`, `pathlib` where avoidable) into the functions that actually use them so hot per-turn hooks stay lean.
3. In `inject-workflow-state.py`, replace `_TAG_RE` DOTALL backtracking over `workflow.md` with linear `str.find("[workflow-state:")` scanning (matching exact tag charset `[A-Za-z0-9_-]+` and closing tag), avoid redundant `Path.resolve()` calls, and read Antigravity `transcript.jsonl` tail cleanly with minimal buffer allocations.
4. Keep `.claude/hooks/*.py` and `.agents/hooks/*.py` dogfood mirrors strictly synchronized with `packages/cli/src/templates/shared-hooks/*.py` so `spec-invariants.test.ts` passes (also note: verify which hooks exist in `.claude/hooks/` vs `.agents/hooks/` and only sync existing twins!).

## Acceptance Criteria

- Byte-compatible hook JSON stdout payloads across Claude, Codex, Gemini, Kiro, and Antigravity fixtures.
- 5-run median `session-start.py` `< 65 ms` and `inject-workflow-state.py` `< 36 ms`.
- `workflow-hooks-guardrails.test.ts` and `spec-invariants.test.ts` pass.

## Out of Scope

- Editing `.trellis/scripts/common/active_task.py` (collision zone with pre-existing tasks).
- Editing `.trellis/scripts/common/{git,session_context}.py` (owned by `04`).
