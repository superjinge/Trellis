# Campaign 2 Implementation Plan

> Authoritative 5-field Task Contract lives in [prd.md](./prd.md). Design and invariant proofs live in [design.md](./design.md).

## Execution Checklist

- [ ] Step 1: Finalize `prd.md`, `design.md`, `implement.md`, `implement.jsonl`, `check.jsonl`; validate and `task.py start`.
- [ ] Step 2: Add `fast-check` to `devDependencies` of `@mindfoldhq/trellis-core` and `@mindfoldhq/trellis` (confirm zero runtime deps in core).
- [ ] Step 3A: Fix C1–C4 in `packages/core/src/mem/internal/sqlite-readonly.ts`.
- [ ] Step 3B: Extract `mergeTrellisGitignore` into `packages/cli/src/utils/gitignore-merge.ts` and import from `packages/cli/src/commands/update.ts`.
- [ ] Step 3C: Audit existing `display_task_status` tests, fix C5–C9 across `task_store.py`, `task.py`, `tasks.py`, `session_context.py`, `paths.py`, `active_task.py`, `task_utils.py`, `context_roots.py`, and mirror identically between `packages/cli/src/templates/trellis/scripts/` and `.trellis/scripts/`.
- [ ] Step 3D: Fix C10 by adding `ProjectScanner.truncateUTF8(_:maxBytes:)` in `trellis-hud` `Sources/TrellisCore/Scanner/ProjectScanner.swift`.
- [ ] Step 4: Implement seeded property test suites:
  - `packages/core/test/property/sqlite-readonly.property.test.ts`
  - `packages/cli/test/property/gitignore-merge.property.test.ts`
  - `packages/cli/test/property/python/test_task_hierarchy_pbt.py`
  - `packages/core/test/property/utf8-and-paths.property.test.ts`
  - `packages/cli/test/property/utf8-truncation.property.test.ts`
  - `packages/cli/test/property/python/test_utf8_and_containment_pbt.py`
- [ ] Step 5: Create 4 versioned golden fixtures in `Trellis/contracts/golden/*.json`, mirror byte-for-byte to `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/*.json`, implement `packages/cli/test/property/golden-contracts.test.ts` and `trellis-hud/Tests/TrellisCoreTests/GoldenContractTests.swift` (registered in `TrellisCoreTests.swift`).
- [ ] Step 6: Run full verification suites in both repos, execute `code-review-expert` Headless Mode audit, update `.trellis/spec/cli/unit-test/conventions.md`, commit cleanly, archive task, and record journal.

## Verification Commands

### Trellis
```bash
diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__
pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test
uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python
python3 ./.trellis/scripts/task.py spec-check
```

### trellis-hud
```bash
cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh
cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/bundle-app.sh
```

## Rollback Points

- **Trellis**: `git revert` the Campaign 2 commit.
- **`trellis-hud`**: `git revert` the Campaign 2 commit.
