# Test Conventions

## Infrastructure

| Item | Value |
| --- | --- |
| Framework / Config | Vitest 4.x · `vitest.config.ts` |
| Include / Exclude | `test/**/*.test.ts` · exclude `third/**` |
| Setup | `test/setup.ts` (`setupFiles`, strips host-shell env vars) |
| Lint / Module | `eslint src/ test/` · ESM (`"type": "module"`, `"module": "NodeNext"`) |
| Coverage | `pnpm test:coverage` (`@vitest/coverage-v8`, `src/**/*.ts` minus `src/cli/index.ts`) |

## Test Isolation (`test/setup.ts`)

`test/setup.ts` deletes host-shell env vars before tests load for three distinct reasons — extend whenever a var matches any trigger:

1. **Resolver user override** (`TRELLIS_CONTEXT_ID`): leaks from parent AI CLI session and hijacks `getContextKey`.
2. **File the hook writes to** (`CLAUDE_ENV_FILE`): `session-start.py` appends `export TRELLIS_CONTEXT_ID=...`; left set, tests pollute the developer's real shell setup file.
3. **Repo redirector** (`CLAUDE_PROJECT_DIR`, `QODER_PROJECT_DIR`, `CODEBUDDY_PROJECT_DIR`, `FACTORY_PROJECT_DIR`, `CURSOR_PROJECT_DIR`, `GEMINI_PROJECT_DIR`, `KIRO_PROJECT_DIR`, `COPILOT_PROJECT_DIR`): redirects hooks at the real repo's `.trellis/` instead of the tmpdir.

Never disable these vars in production code — groups 1 and 3 are real user features. Tests exercising an override set it in `beforeEach` and restore in `afterEach`.

## What to Test & File Naming

- Mirror `src/` under `test/`: `.test.ts` for unit tests, `.integration.test.ts` for end-to-end flows, `test/regression.test.ts` for historical regressions.
- **Must write**: pure/utility logic (boundary values), bug fixes (regression tests), init/update behavior changes (integration tests). New platforms and migration manifests are auto-validated by `registry-invariants.test.ts`.
- **Skip**: pure template/doc text changes, CLI flag description edits.
- **Must update**: adding a command/skill updates `EXPECTED_COMMAND_NAMES` / `EXPECTED_SKILL_NAMES` in affected `test/templates/` files and the platform-integration spec table.

## Structure & Assertions

- Use isolated `fs.mkdtempSync` temp dirs per test; remove in `afterEach` and call `vi.restoreAllMocks()` (plus `vi.unstubAllGlobals()` if used).
- Prefer exact matchers (`toBe`, `toEqual`) over loose checks (`toBeTruthy`). For no-op assertions, diff full directory path/content snapshots before vs after.
- ESLint applies equally to tests: avoid `any`, non-null assertions (`!`), and bare empty mock functions.
- Number test scenarios (`#1`, `#2`, ...) for PRD traceability. No order dependency, timers, network, or global state.

## Anti-Patterns to Avoid

1. **Hardcoded counts on growing sets** (manifests, scripts, platforms) — derive expected counts dynamically from filesystem or registry.
2. **Tautological assertions** (`getToolConfig(id) === AI_TOOLS[id]`) — test consumer behavior instead of trivial property lookups.
3. **Redundant TS type checks** (`typeof x === "string"`, `Array.isArray(x)`) — rely on strict TypeScript.
4. **Cross-file duplicate invariants** — keep each invariant in one canonical test file (e.g. `registry-invariants.test.ts` for registry uniqueness; `index.test.ts` for derived helpers).
5. **Redundant assertions within a test** — e.g. checking `length > 0` separately from `JSON.parse`.
6. **Stale regression tests after moving code** — grep `test/regression.test.ts` when relocating code between files and update the assertion target.
7. **Tautological inputs** — if an assertion passes even with the guarded feature deleted (e.g. hash never enters the `update.skip` branch), the test gives false confidence. Always construct input that reaches the target branch.

## Bug-Fix Tests Must Reproduce Reported Flag Combination

Do NOT add convenience flags (`force: true`, `skipExisting`, `--no-confirm`) to simplify a bug-fix test if those flags bypass guards in the production entry path (e.g. `init({ yes: true, user: "alice", force: true })` skips `handleReinit`). Line up test args against the reporter's exact command; test the bypass variant only as a separate sibling case. See `cli/backend/quality-guidelines.md` → "Routing Fixes: Audit ALL Entry Paths".

## Load-Bearing Fixture Helpers

Before modifying a shared fixture helper (e.g. seeding `tasks/archive/` inside `simulateExistingCheckout()`), grep all callers and check whether production predicates flip silently (e.g. `tasksEmpty`). Document load-bearing fixture invariants in JSDoc.

## Property-Based Tests & Cross-Repo Golden Contracts

- **Deterministic seeding**: pass a fixed seed to `fast-check` (`Number(process.env.FC_SEED ?? 20261231)`) and `@settings(derandomize=True, ...)` to `hypothesis`.
- **Locations**:
  - Core TS: `packages/core/test/property/*.property.test.ts` (`fast-check` is `devDependencies`-only; `packages/core` stays zero-runtime-dep).
  - CLI TS: `packages/cli/test/property/*.property.test.ts` and `golden-contracts.test.ts`.
  - Python: `packages/cli/test/property/python/test_*_pbt.py` — **never** under `.trellis/scripts/` (breaks byte-parity check against `packages/cli/src/templates/trellis/scripts/`). Run via:
    ```bash
    uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python
    ```
- **Golden contracts**: versioned fixtures (`schemaVersion: 1`) at `contracts/golden/*.json` MUST stay byte-identical with `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/*.json` (enforced by `packages/cli/test/property/golden-contracts.test.ts` and `trellis-hud` `GoldenContractTests.swift`).
