# Design — `05-spec-and-workflow-validator-fastpath`

- **Owning Modules & Locality**: `spec_check.py`, `workflow_check.py` (+ template twins), and `packages/cli/src/utils/workflow-validator.ts`.
- **Depth & Deletion Test**: Centralizes symlink-safe relative containment and single-pass drift history inside `spec_check.py` without changing callers or report schemas.

## Technical Approach

1. **`spec_check.py` Lexical Fast Containment**:
   - Compute `norm = os.path.normpath(os.path.join(base_dir, target))`; reject immediately if not prefixed by `root_str + os.sep` (and `!= root_str`).
   - Only when `not os.path.islink(...)` is unverified, cache `os.path.realpath` per *directory* (at most ~10 unique dirs in `.trellis/spec/` instead of 353 file calls!) + check `os.path.islink(norm)` for final file.
   - Single-pass `git log --format=__TRELLIS_COMMIT__%x00%ct --name-only` (bounded to tracking latest timestamp per file and counting commits since each spec's last update) inside `_collect_stale_specs`.
2. **Single-Pass Workflow Validators (`workflow_check.py` & `workflow-validator.ts`)**:
   - Split normalized lines once, track `inFence`, `fenceMarker`, `inPhaseIndex`, `inStateBlock`, `inContBlock`, and `platformStack` in one linear pass over lines while keeping exact rule semantics (`W01–W06`, `W08`).
   - Keep `workflow_check.py` and `workflow-validator.ts` parity locked via `workflow-contract-parity.test.ts`.
