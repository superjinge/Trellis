# Backend Development Guidelines

Entry point for backend/CLI conventions (`packages/cli`, `packages/core`, `.trellis/scripts`).

## Guidelines Index

| Guide | Focus |
|-------|-------|
| [Directory Structure](./directory-structure.md) | Monorepo layout, dogfood twins, build copy |
| [Script Conventions](./script-conventions.md) | Python 3.9+ standards for `.trellis/scripts/` |
| [Error Handling](./error-handling.md) | Error types and fail-open/closed rules |
| [Quality Guidelines](./quality-guidelines.md) | Code standards, audits, forbidden patterns |
| [Logging Guidelines](./logging-guidelines.md) | Structured logging and log levels |
| [Migrations](./migrations.md) | Versioned template migrations |
| [Filesystem Safety](./filesystem-safety.md) | Atomic writes, containment, destructive-op gates |
| [Release Process](./release-process.md) | CI publishing, versioning, submodule order |
| [Trellis Core SDK](./trellis-core-sdk.md) | `@mindfoldhq/trellis-core` / CLI boundary |
| [Platform Integration](./platform-integration.md) | Adding and maintaining AI CLI platforms |
| [Workflow-State Contract](./workflow-state-contract.md) | Breadcrumb parser, tags, reachability |
| [Configurator Shared Helpers](./configurator-shared.md) | `configurators/shared.ts` surface & invariants |
| [`tl mem` Command](./commands-mem.md) | Session memory indexing, cleaning, search |
| [`trellis upgrade` Command](./commands-upgrade.md) | Global CLI self-upgrade wrapper |
| [`trellis update` Command](./commands-update.md) | Update pipeline, flags, hashing, apply |
| [`trellis workflow` Command](./commands-workflow.md) | Workflow templates, hash ownership, validation |
| [`trellis platforms` Command](./commands-platforms.md) | Configured AI platforms report |
| [`trellis uninstall` Command](./commands-uninstall.md) | Removal plan, dispatch table, execution |
| [`trellis ablate` / `restore` Commands](./commands-ablate.md) | Reversible ablation and restore |
| [Uninstall Scrubbers](./uninstall-scrubbers.md) | Structured config scrubbers |
| [`trellis channel` Command](./commands-channel.md) | Multi-agent channel runtime & supervisors |

## Split Topic Sub-Specs

### Platform Integration
- [checklist-registry.md](./platform-integration/checklist-registry.md) · [checklist-shared-skills.md](./platform-integration/checklist-shared-skills.md) · [checklist-runtime.md](./platform-integration/checklist-runtime.md) · [checklist-codex-and-tests.md](./platform-integration/checklist-codex-and-tests.md)
- [hooks-and-extensions.md](./platform-integration/hooks-and-extensions.md) · [subagent-context-classes.md](./platform-integration/subagent-context-classes.md) · [subagent-dispatch-contract.md](./platform-integration/subagent-dispatch-contract.md)
- [artifacts-and-limits.md](./platform-integration/artifacts-and-limits.md) · [session-start-budget.md](./platform-integration/session-start-budget.md) · [workflow-state-breadcrumb.md](./platform-integration/workflow-state-breadcrumb.md) · [bootstrap-and-pitfalls.md](./platform-integration/bootstrap-and-pitfalls.md)

### Script Conventions
- [layout-and-standards.md](./script-conventions/layout-and-standards.md) · [shared-io-log-git.md](./script-conventions/shared-io-log-git.md) · [active-task-core.md](./script-conventions/active-task-core.md) · [active-task-tickets-and-env.md](./script-conventions/active-task-tickets-and-env.md)
- [cross-platform-and-hooks.md](./script-conventions/cross-platform-and-hooks.md) · [git-safety.md](./script-conventions/git-safety.md) · [cli-modes-and-config.md](./script-conventions/cli-modes-and-config.md) · [patterns-and-errors.md](./script-conventions/patterns-and-errors.md)

### `tl mem` · `trellis channel` · Quality · Configurator · Update
- `commands-mem/`: [platform-indexing.md](./commands-mem/platform-indexing.md) · [search-and-filtering.md](./commands-mem/search-and-filtering.md) · [phase-slicing.md](./commands-mem/phase-slicing.md) · [pitfalls-and-tests.md](./commands-mem/pitfalls-and-tests.md)
- `commands-channel/`: [signatures.md](./commands-channel/signatures.md) · [contracts-events-and-oom.md](./commands-channel/contracts-events-and-oom.md) · [contracts-codex-and-layout.md](./commands-channel/contracts-codex-and-layout.md) · [validation-tests-and-patterns.md](./commands-channel/validation-tests-and-patterns.md)
- `quality-guidelines/`: [cli-design-patterns.md](./quality-guidelines/cli-design-patterns.md) · [audits-and-native-policy.md](./quality-guidelines/audits-and-native-policy.md)
- `configurator-shared/`: [helpers-and-template-maps.md](./configurator-shared/helpers-and-template-maps.md) · [invariants-and-pitfalls.md](./configurator-shared/invariants-and-pitfalls.md)
- `commands-update/`: [plan-flags-and-apply.md](./commands-update/plan-flags-and-apply.md) · [hashing-pitfalls-and-tests.md](./commands-update/hashing-pitfalls-and-tests.md)

## Pre-Development Checklist

- Module/seam design or refactors → apply `codebase-design` skill.
- Read the matching guide above before editing `commands/*`, `configurators/shared.ts`, `packages/core/**`, hooks, scripts, migrations, `workflow.md`, or destructive file paths.
- Consult [unit-test/conventions.md](../unit-test/conventions.md) for testing rules; dogfood/frontmatter/spec health invariants are enforced by `packages/cli/test/contracts/spec-invariants.test.ts`.

## Quality Check

1. Inspect `git diff --name-only` and check [quality-guidelines.md](./quality-guidelines.md) plus touched domain specs.
2. Add/update unit, regression, or integration tests for new logic, bug fixes, and init/update changes.
3. Run `pnpm lint && pnpm typecheck` and `code-review-expert` Headless Mode on non-trivial diffs before Phase 3.4 commit.

**Language**: English.
