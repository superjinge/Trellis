# Campaign 3: Shared-Hooks Deduplication & Monolith Deepening

## Goal

Eliminate cross-file helper duplication across `packages/cli/src/templates/shared-hooks/*.py`, deepen the `packages/cli/src/commands/update.ts` monolith into cohesive sub-modules, and decompose `trellis-hud`'s `HUDStore.swift` into domain-focused `@Observable @MainActor` sub-stores — preserving 100% of external contracts, Campaign 1 hot-path performance invariants, and Campaign 2 property-test / golden-contract parity.

## Task Contract

- **Blocked by**: `12-31-opt-02-property-tests-contracts` (completed & archived)
- **Owned Files / Boundary**:
  - `Trellis`: `packages/cli/src/templates/shared-hooks/**`, `.agents/hooks/**`, `.claude/hooks/**`, `packages/cli/src/commands/update/**`, `packages/cli/src/commands/update.ts`, affected test fixtures & specs
  - `trellis-hud`: `Sources/TrellisHUDApp/App/HUDStore.swift` and `Sources/TrellisHUDApp/App/Stores/*.swift`
- **Interfaces — Produces**:
  - Single co-located shared runtime module `packages/cli/src/templates/shared-hooks/_hook_runtime.py` exported via `SHARED_HOOK_RUNTIME_FILE` / `getSharedHookRuntimeScript()` in `packages/cli/src/templates/shared-hooks/index.ts`, yielding **0 cross-file duplicated top-level helper definitions** across the 5 hook scripts.
  - Acyclic `packages/cli/src/commands/update/` sub-modules (`types.ts`, `config-and-managed.ts`, `snapshot-backup.ts`, `template-collector.ts`, `migrations-runner.ts`, `apply-and-reporting.ts`) behind `packages/cli/src/commands/update.ts` preserving all existing public and `@internal` exports.
  - Decomposed `HUDStore` sub-stores under `Sources/TrellisHUDApp/App/Stores/` (`HUDDataProvider.swift`, `HUDWorkspaceStore.swift`, `HUDHistoryStore.swift`, `HUDUpgradeStore.swift`, `HUDRuntimeStore.swift`), keeping `HUDStore.handleWorkspaceChange(_ batch: WorkspaceChangeBatch)` as the single FSEvents ingress seam.
- **Interfaces — Consumes**:
  - Campaign 1 `WorkspaceChangeScope`, `WorkspaceChangeBatch`, `WorkspaceChangeClassifier`, `WorkspaceRefreshPlan`, `HUDStore.handleWorkspaceChange(_ batch: WorkspaceChangeBatch)`, `ProjectScanner.scanRuntimeSessions(projectPath: String) -> [String: [String]]`, `ProjectScanner.clearArchiveCache()`, and CLI lazy-loading contract in `packages/cli/src/cli/index.ts`.
  - Campaign 2 property test suites (`fast-check` + `hypothesis`) and shared JSON golden contract fixtures (`contracts/golden/*.json` ↔ `Tests/TrellisCoreTests/Fixtures/golden/*.json`).
- **Observable Verification**:
  - `Trellis`: dogfood hook parity (`.agents/hooks/` and `.claude/hooks/`), zero cross-file duplicate function AST audit, `pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test`, `uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python`, `python3 ./.trellis/scripts/task.py spec-check`, and `node packages/cli/bin/trellis.js --version`.
  - `trellis-hud`: `cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh && ./scripts/bundle-app.sh` plus `codesign --verify --deep --strict build/TrellisHUD.app`.

## Acceptance Criteria

- **AC-1 (`shared-hooks` dedup)**:
  - Single co-located `_hook_runtime.py` shipped automatically alongside every platform's declared shared hooks via `getSharedHookScriptsForPlatform`.
  - **0** cross-file duplicated top-level helper `def` definitions (excluding `main`) across `guard-workflow-write.py`, `inject-shell-session-context.py`, `inject-subagent-context.py`, `inject-workflow-state.py`, `session-start.py`, and `_hook_runtime.py`, enforced permanently by an automated AST test in `packages/cli/test/templates/shared-hooks.test.ts`.
  - Note on LOC baseline: AST audit measured 2,417 LOC of duplicated non-`main` functions out of 8,756 LOC total across the 5 hook scripts (~28% of the original corpus). Eliminating 100% of cross-file duplicates plus Win32/bootstrap boilerplate yields ~2,000–2,500 net LOC reduction without artificial compression or collapsing independent entrypoints into a monolith.
  - Dogfood directories `.agents/hooks/` and `.claude/hooks/` are synced byte-for-byte with `packages/cli/src/templates/shared-hooks/`.
- **AC-2 (`update.ts` deepening)**:
  - `packages/cli/src/commands/update.ts` (3,346 LOC baseline) is reduced to a thin orchestrator (~350–500 LOC) delegating to 6 acyclic sub-modules under `packages/cli/src/commands/update/`.
  - 100% of existing public and `@internal` exports from `packages/cli/src/commands/update.ts` remain intact so no callers or unit/integration tests break.
- **AC-3 (`HUDStore.swift` decomposition)**:
  - `Sources/TrellisHUDApp/App/HUDStore.swift` (2,303 LOC baseline) is reduced to a root facade/coordinator (~450–550 LOC) owning 4 `@Observable @MainActor` sub-stores (`workspace`, `history`, `upgrade`, `runtime`) plus supporting `HUDDataProvider.swift`.
  - `HUDStore.handleWorkspaceChange(_ batch: WorkspaceChangeBatch)` stays the single FSEvents ingress seam, and all existing SwiftUI views, `@Bindable` bindings, `AppDelegate`, and `HUDPanelController` compile and work without rewrites.
- **AC-4 (Safety net parity)**:
  - All existing tests, Campaign 1 CLI startup latency invariant, Campaign 2 property tests & golden fixtures, `basedpyright`, `eslint`, `tsc`, `spec-check`, and `trellis-hud` build/test/bundle/codesign pass with 0 errors.

## Constraints & Non-Goals

- Preserve `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1` fast-exit env gates directly inside the hook entrypoints before importing `_hook_runtime`.
- Preserve `CLAUDE_PROJECT_DIR` as the final key in `env_map` inside `detect_platform`.
- Preserve PEP 604 `from __future__ import annotations` in all distributed Python files (no runtime `isinstance(x, A | B)`).
- Preserve `.developer` strict regex `/^\s*name\s*=\s*(.+?)\s*$/m` in migration task generation.
- Keep existing `update-backup.ts`, `update-diff.ts`, and `update-legacy-skills.ts` untouched to avoid unnecessary churn.
- Do not stage unrelated untracked files (`.idea/`, `pi-agy-workflow-review.md`, `12-31-opt-04-*`, `12-31-trellis-hud-workflow-optimization/`).
