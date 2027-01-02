# Child 05: Spec & Workflow Checks — Lexical Containment & Single-Pass Validators

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `none`
- **Owned Files / Boundary**: `.trellis/scripts/common/spec_check.py`, `.trellis/scripts/common/workflow_check.py`, `packages/cli/src/templates/trellis/scripts/common/spec_check.py`, `packages/cli/src/templates/trellis/scripts/common/workflow_check.py`, `packages/cli/src/utils/workflow-validator.ts`, `packages/cli/test/workflow-contract-parity.test.ts`, `packages/cli/test/workflow-cli-validate.test.ts`
- **Interfaces — Produces**:
  - `packages/cli/src/utils/workflow-validator.ts`:
    - `export function validateWorkflowContent(content: string, options?: ValidateWorkflowOptions): WorkflowValidationResult`
    - `export function validateWorkflowFile(filePath: string, options?: ValidateWorkflowOptions): WorkflowValidationResult`
- **Interfaces — Consumes**: `none`
- **Observable Verification**:
  - `python3 ./.trellis/scripts/task.py spec-check --drift && python3 ./.trellis/scripts/task.py workflow-check && pnpm --filter @mindfoldhq/trellis test test/workflow-contract-parity.test.ts test/workflow-cli-validate.test.ts test/contracts/spec-invariants.test.ts`

## Trellis Channel Coordination

- **Worker handle**: `--as 05-spec-and-workflow-validator-fastpath`
- **Forum threads**: `contracts-python-hooks`, `benchmarks-ledger` on `perf-elevation-board`
- **Publish on completion**: post verified Contract C-06 confirmation & `spec-check`/`workflow-check` timings to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Baseline (`E-05`)**:
  - `analyze_spec_health` takes `38 ms` in-process (inside `get_context.py`!) because `_resolve_link_within_root` calls `Path.resolve()` (`realpath` syscall) `353+` times per invocation.
  - `task.py spec-check --drift` takes `127.35 ms` due to repeated `git` queries per spec group.
  - `task.py workflow-check` takes `75.81 ms`; `workflow-validator.ts` scans lines multiple times across W01–W08 passes.
- **Target**:
  - `analyze_spec_health` (no drift): `< 5 ms` in-process (>7x).
  - `task.py spec-check --drift`: `< 55 ms` CLI (>2.3x) using a single `git log` stream.
  - `workflow_check.py` / `workflow-validator.ts`: single-pass line scanners preserving 100% `W01–W06`, `W08` parity.

## Requirements

1. Replace unconditional `Path.resolve()` calls in `_resolve_link_within_root` with lexical `os.path.normpath` containment check against `root_resolved`; invoke `realpath` only when the candidate path actually crosses a symlink (checking `os.path.islink` on existing path segments or final target once per unique dir via local dict within the single call).
2. Stream `git log --format=%H%x00%ct --name-only` once during `--drift` mode to compute `commits_behind`, `days_stale`, and last-commit timestamps for every spec & matched source file in `O(commits + files)` memory instead of spawning `git` per spec.
3. Collapse redundant regex/line passes in `workflow_check.py` and `workflow-validator.ts` into single-pass state machines emitting identical `WorkflowIssue` codes, lines, severities, and capabilities.
4. Keep `.trellis/scripts/common/{spec_check,workflow_check}.py` byte-identical to their template twins.

## Acceptance Criteria

- In-process `analyze_spec_health` `< 5 ms` on this repository's `.trellis/spec/`.
- `task.py spec-check --json` and `--drift` match baseline report fields identically; `--drift` completes in `< 55 ms`.
- Symlink-escape containment test proves links escaping `repo_root` are still rejected cleanly.
- `workflow-contract-parity.test.ts`, `workflow-cli-validate.test.ts`, and `spec-invariants.test.ts` all pass.

## Out of Scope

- Changing `W01–W08` rules or spec soft/hard size limits.
- Editing `session_context.py` (owned by `04`) or `template-hash.ts` (owned by `12`).
