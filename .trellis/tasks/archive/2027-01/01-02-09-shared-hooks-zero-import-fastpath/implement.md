# Implementation Plan — `09-shared-hooks-zero-import-fastpath`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Pull upstream contracts via `trellis channel thread perf-elevation-board contracts-python-hooks --raw`.
2. Benchmark all 5 shared hooks (5-run median) and capture baseline stdout JSON payloads.
3. Lazy-load cold imports in `_hook_runtime.py`.
4. Switch `session-start.py` to in-process `common.session_context.get_context_text` (reusing single git status call where available).
5. Replace DOTALL regex parsing with linear `str.find` scanner in `inject-workflow-state.py`; inspect `inject-subagent-context.py`, `guard-workflow-write.py`, and `inject-shell-session-context.py` for eager cold imports.
6. Sync matching dogfood mirrors under `.claude/hooks/` and `.agents/hooks/`.
7. Verify payload diff, `< 65 ms` / `< 36 ms` targets, `workflow-hooks-guardrails.test.ts`, and `spec-invariants.test.ts`; publish timings to `perf-elevation-board`.
