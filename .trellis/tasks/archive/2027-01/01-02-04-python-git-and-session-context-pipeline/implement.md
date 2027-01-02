# Implementation Plan — `04-python-git-and-session-context-pipeline`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Snapshot baseline `get_context.py` text/JSON output and 5-run median wall clock + `cProfile` breakdown.
2. Add `collect_git_status_and_branch` to `.trellis/scripts/common/git.py` and mirror to `packages/cli/src/templates/trellis/scripts/common/git.py`.
3. Update `session_context.py` (and template twin) to use `collect_git_status_and_branch`, concurrent `status`/`log` + polyrepo collection, and zero-Node `package.json` version resolution.
4. Keep `git_context.py` (and template twin) aligned if any helper signature changes.
5. Add unit/parity tests (`packages/cli/test/scripts/session-context-perf.test.ts` invoking Python helper against temp git repos covering clean/dirty/detached/unborn/non-Git/symlinked-package-json).
6. Run `python3 ./.trellis/scripts/get_context.py`, diff output against baseline, run `pnpm --filter @mindfoldhq/trellis test test/contracts/spec-invariants.test.ts test/scripts/session-context-perf.test.ts`.
7. Post Contract C-05 and before/after `cProfile` timings to `perf-elevation-board` (`contracts-python-hooks`, `benchmarks-ledger`).
