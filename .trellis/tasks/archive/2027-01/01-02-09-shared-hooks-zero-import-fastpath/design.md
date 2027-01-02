# Design — `09-shared-hooks-zero-import-fastpath`

- **Owning Modules & Locality**: `packages/cli/src/templates/shared-hooks/*.py` and matching dogfood twins under `.claude/hooks/` and `.agents/hooks/`.
- **Depth & Deletion Test**: Reuses `common.session_context.get_context_text` directly in-process instead of re-booting Python inside Python (`+27 ms` + duplicate module imports).

## Technical Approach

1. **`session-start.py`**: Add `trellis_dir / "scripts"` to `sys.path`, call `get_context_text` in-process (guarding exceptions cleanly so hook stays fail-open with fallback message). Also avoid re-importing `common.active_task` and running a separate `git status` if `get_context_text` / `collect_git_status_and_branch` already fetched the repo git state in the same invocation!
2. **`inject-workflow-state.py`**:
   - Linear block extractor using `content.find("[workflow-state:")` -> parse tag id -> find matching `[/workflow-state:<id>]` (exact semantic parity with `_TAG_RE`, zero catastrophic backtracking on malformed files).
   - Minimize imports before the early-exit no-`.trellis/` guard.
3. **`_hook_runtime.py`**: Move heavy stdlib imports into slow-path helpers only (`probe_linked_main_worktree`, `decode_file_uri_or_local_path`, etc.).
4. **Dogfood Sync**: Copy each edited template hook verbatim to its existing dogfood mirrors (`.claude/hooks/`, `.agents/hooks/`) and verify via `spec-invariants.test.ts`.
