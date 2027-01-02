# Implementation Plan — `05-spec-and-workflow-validator-fastpath`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Snapshot baseline JSON output of `task.py spec-check --json --drift` and `task.py workflow-check`, plus in-process `analyze_spec_health` timing.
2. Optimize `_resolve_link_within_root` and `_collect_stale_specs` in `.trellis/scripts/common/spec_check.py` and mirror to template twin.
3. Convert `.trellis/scripts/common/workflow_check.py` (+ template twin) and `packages/cli/src/utils/workflow-validator.ts` to single-pass scanners.
4. Run GitNexus `impact`/`detect_changes` on `validateWorkflowMarkdown` and `validateWorkflowFile`.
5. Run `python3 ./.trellis/scripts/task.py spec-check --drift`, `python3 ./.trellis/scripts/task.py workflow-check`, and `pnpm --filter @mindfoldhq/trellis test test/workflow-contract-parity.test.ts test/workflow-cli-validate.test.ts test/contracts/spec-invariants.test.ts`.
6. Publish Contract C-06 confirmation & benchmark comparison to `perf-elevation-board` (`contracts-python-hooks`, `benchmarks-ledger`).
