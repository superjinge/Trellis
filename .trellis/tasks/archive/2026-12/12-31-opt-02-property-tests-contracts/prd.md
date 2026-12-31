# Campaign 2: Property Tests, Formal Invariants & Cross-Repo Golden Contracts

## Task Contract

- **Blocked by**: `12-31-opt-01-hotpath-perf` (completed and archived as `f10305b5` / `74ab698`)
- **Owned Files / Boundary**:
  - `Trellis`:
    - `packages/core/src/mem/internal/sqlite-readonly.ts` (fixes C1–C4)
    - `packages/cli/src/utils/gitignore-merge.ts`, `packages/cli/src/commands/update.ts` (seam extraction for `mergeTrellisGitignore`)
    - `.trellis/scripts/{task.py,common/task_store.py,common/tasks.py,common/session_context.py,common/paths.py,common/active_task.py,common/task_utils.py,common/context_roots.py}` and byte-identical mirror under `packages/cli/src/templates/trellis/scripts/` (fixes C5–C9)
    - `packages/core/test/property/**`, `packages/cli/test/property/**` (including `packages/cli/test/property/python/**` — Python PBT lives outside `.trellis/scripts/` because `packages/cli/test/regression.test.ts` enforces exact `.py` file-set byte-parity between `.trellis/scripts/` and `packages/cli/src/templates/trellis/scripts/`)
    - `contracts/golden/*.json` (versioned schemaVersion 1 fixtures)
    - `.trellis/spec/cli/unit-test/conventions.md` (concise PBT & golden contract guidance)
  - `trellis-hud`:
    - `Sources/TrellisCore/Scanner/ProjectScanner.swift` (fix C10: UTF-8-safe `truncateUTF8`)
    - `Tests/TrellisCoreTests/Fixtures/golden/*.json` (byte-identical mirror of `Trellis/contracts/golden/*.json`)
    - `Tests/TrellisCoreTests/GoldenContractTests.swift` and registration in `Tests/TrellisCoreTests/TrellisCoreTests.swift`
- **Interfaces — Produces**:
  - Extracted `mergeTrellisGitignore(existingContent, templateContent?)` helper in `packages/cli/src/utils/gitignore-merge.ts`.
  - Pure `ProjectScanner.truncateUTF8(_ data: Data, maxBytes: Int) -> Data` helper in `trellis-hud`.
  - `get_archived_task_names(tasks_dir)` and optional `archived_names` parameter on `display_task_status` in `common/tasks.py`.
  - Seeded `fast-check` + `hypothesis` property-based test suites covering SQLite parsing, `.gitignore` merging & worktree sync, task hierarchy state machine, UTF-8 truncation, and path containment.
  - Four versioned JSON golden contract fixtures locking Trellis ↔ `trellis-hud` parity (`task-hierarchy-v1.json`, `worktree-roots-v1.json`, `hook-events-v1.json`, `workflow-selection-v1.json`).
- **Interfaces — Consumes**:
  - Trellis `sqlite-readonly.ts`, `worktree-bootstrap.ts`, `task_store.py`, `tasks.py`, `task_utils.py`, `paths.py`, `active_task.py`, `context_roots.py`, `workflow_selection.py`, `config.py`, and UTF-8 truncation helpers across Python/OpenCode JS/Pi TS/OMP TS.
  - `trellis-hud` `ProjectScanner`, `TaskHierarchy`, `WorktreeResolver`, `HookEventParser`, `HookResponsePolicy`, `WorkflowParser`, `SpecAndGitAnalyzer`.
- **Observable Verification**:
  - `Trellis`: `diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__` empty; `pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test`; `uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python`; `python3 ./.trellis/scripts/task.py spec-check`.
  - `trellis-hud`: `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh` and `./scripts/bundle-app.sh`.

## Goal & Requirements

1. Convert high-churn historical bug classes and implicit invariants into deterministic, seeded property-based tests (`fast-check` + `hypothesis`) across both TS/JS and Python.
2. Fix all 10 verified counterexamples (C1–C10) uncovered by the read-only invariant audit:
   - C1–C4: `sqlite-readonly.ts` table-level `PRIMARY KEY (col)` rowid alias & `DESC` exclusion, comment/quote/literal-aware `CREATE TABLE` parsing, `WITHOUT ROWID` PK detection ignoring string defaults, `ALTER TABLE ADD COLUMN` omitted trailing defaults & strict `decodeRecord` bounds checks.
   - C5–C6: `task_store.py::cmd_add_subtask` DAG cycle/self-parent/active-dir enforcement; `task.py::cmd_list` cycle-safe traversal and fallback sweep so text count matches `--json` count.
   - C7: `tasks.py::display_task_status` parity with `trellis-hud` `TaskHierarchy.swift::displayStatus` when a planning parent has archived children.
   - C8–C9: NUL-byte rejection and safe `ValueError` handling across `paths.py::resolve_task_ref`, `active_task.py::resolve_task_ref`, `task_utils.py::resolve_task_dir`, and `context_roots.py::{resolve_context_path, discover_skill_file}`.
   - C10: UTF-8-safe document truncation in `trellis-hud` `ProjectScanner.swift::loadTaskDocument`.
   - C11 (discovered by `fast-check`): `sqlite-readonly.ts::readSignedBE` exact `BigInt` two's-complement decoding for negative 8-byte safe integers.
3. Add 4 versioned JSON golden contract fixtures (`schemaVersion: 1`) executed by both `Trellis` and `trellis-hud`, including a byte-parity check against the sibling `Trellis` repo when present.

## Acceptance Criteria

- [ ] All 10 confirmed counterexamples (C1–C10) are fixed cleanly and covered by regression/property tests.
- [ ] All 4 property test suites (`sqlite-readonly`, `gitignore-merge` + worktree bootstrap, stateful `task_hierarchy` PBT, UTF-8 truncation + path containment in TS & Python) pass deterministically with seeded reproducibility.
- [ ] All 4 cross-repo golden fixtures exist identically in both repos and pass in both test suites.
- [ ] `packages/core/package.json` keeps zero runtime dependencies (`fast-check` in `devDependencies` only).
- [ ] Dogfood `.trellis/scripts/` and template `packages/cli/src/templates/trellis/scripts/` remain byte-identical.
- [ ] `code-review-expert` Headless Mode audit completes with all P0/P1/P2 findings resolved.
