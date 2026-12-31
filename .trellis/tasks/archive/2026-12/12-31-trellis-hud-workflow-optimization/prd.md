# Trellis, HUD & Workflow Optimization Roadmap

## Goal

Optimize `/Users/superjinge/Documents/doc/Github/Trellis` and `/Users/superjinge/Documents/doc/Github/trellis-hud` across four engineering lenses—hot-path performance, codebase reduction, bug-to-property-test conversion, and implicit invariant enforcement—delivered sequentially as four independently verifiable campaigns (`#1 -> #2 -> #3 -> #4`).

## Problem Statement

An evidence-based audit of both repositories surfaced distinct, measurable bottlenecks:

1. **Performance**:
   - `node packages/cli/bin/trellis.js --version` takes **~390ms** because `packages/cli/src/cli/index.ts` eagerly imports all commands and configurators (`configurators/index.js` 177.9ms, `init.js` 74.6ms, `ablate.js` 43.2ms, `channel/index.js` 25.1ms, `mem.js` 10.8ms — ~341.6ms before executing `--version`).
   - `trellis-hud` watches `.trellis/.runtime/sessions/*.json` via `FSEventsWatcher` and triggers a full `HUDStore.refreshAll()` on every change, unconditionally re-running `discoverProjects`, scanning the 10MB `.trellis/tasks/archive/` directory, invoking `git` subprocesses, reading specs, and scanning channels.
2. **Bug Recurrence & Missing Property Tests**:
   - 81 of the last 200 commits in `Trellis` (40.5%) are `fix` commits, yet there are 0 `fast-check` or `hypothesis` property-based tests. High-churn areas include `.gitignore` merge/negation rules, `sqlite-readonly.ts`, parent-child task hierarchy, UTF-8/path containment, and multi-workspace/session isolation.
   - Trellis (TS/Python) and `trellis-hud` (Swift) duplicate several parsing/hierarchy rules without shared golden contract fixtures, leading to mirrored bug fixes across repos.
3. **Codebase Duplication & Monoliths**:
   - Five scripts under `packages/cli/src/templates/shared-hooks/` (8,944 LOC total) duplicate 26 functions across files (11 core helpers copied in all 5 files).
   - Overgrown monoliths (`packages/cli/src/commands/update.ts` 3,382 LOC; `Sources/TrellisHUDApp/App/HUDStore.swift` 1,984 LOC) concentrate unrelated responsibilities and raise regression risk.
4. **Workflow, Spec & Hook Burden**:
   - `task.py spec-check --drift` passes with 0 hard errors but reports **49 soft warnings** (`> 9400` chars). `session-start.py` emits **16.4KB** (~442ms) and `.agents/hooks.json` binds 14 command invocations including every `run_command` / `write_file` / `edit_file` (~50ms+ Python cold start each).
   - Small/medium edits routinely bypass task ceremony (12 stale active tasks remain open), indicating a need for explicit Fast-Track vs Full-Track workflow tiers.

## Child Task Map (Sequential Execution: `#1 -> #2 -> #3 -> #4`)

| Order | Child Directory | Campaign | Priority | Status |
| :---: | --- | --- | :---: | --- |
| 1 | `12-31-opt-01-hotpath-perf` | Campaign 1: Hot-Path Performance (HUD Incremental Refresh & CLI Lazy Loading) | P0 | planning (first to start) |
| 2 | `12-31-opt-02-property-tests-contracts` | Campaign 2: Property Tests & Cross-Repo Golden Contracts | P1 | planning |
| 3 | `12-31-opt-03-dedup-and-deepening` | Campaign 3: Shared-Hooks Deduplication & Monolith Deepening | P1 | planning |
| 4 | `12-31-opt-04-workflow-spec-slimming` | Campaign 4: Workflow, Spec & Hook Burden Reduction | P2 | planning |

## Cross-Child Acceptance Criteria

- **AC-1 (Hot-Path Performance — owned by `12-31-opt-01-hotpath-perf`)**:
  - `node packages/cli/bin/trellis.js --version` runs in `< 90ms` (down from ~390ms) with 100% CLI flag, help, exit-code, and error-handling parity across every subcommand.
  - `trellis-hud` routes FSEvents by granular `WorkspaceChangeScope` so `.runtime/sessions` updates skip `discoverProjects`, `scanArchivedTasks`, `git`, `specs`, and `channels`; `ProjectScanner.scanArchivedTasks` reuses stat-validated cached snapshots with zero file reads on cache hit.
- **AC-2 (Property Tests & Golden Contracts — owned by `12-31-opt-02-property-tests-contracts`)**:
  - Property-based tests (`fast-check` + `hypothesis`) cover `.gitignore` merging (differential vs `git check-ignore`), `sqlite-readonly.ts` (differential vs `sqlite3`), task hierarchy state machine, and UTF-8/path containment.
  - Shared Trellis ↔ `trellis-hud` golden fixtures verify parsing/hierarchy parity in both repos' test suites.
- **AC-3 (Deduplication & Monolith Deepening — owned by `12-31-opt-03-dedup-and-deepening`)**:
  - Cross-file duplicated helpers across the 5 `shared-hooks/*.py` files are reduced to 0 (target ~40–60% LOC reduction), and `update.ts` / `HUDStore.swift` are decomposed along clean deep-module seams with all existing and Campaign 2 tests passing.
- **AC-4 (Workflow, Spec & Hook Burden — owned by `12-31-opt-04-workflow-spec-slimming`)**:
  - Oversized spec soft warnings are sharply reduced by moving mechanically verifiable rules into executable checks.
  - High-frequency hooks gain fast-exit paths when no active task / non-target path applies, and Fast-Track vs Full-Track workflow tiers are formally documented and validated.

## Constraints & Out of Scope

- Preserve full backwards compatibility of `trellis-card-hook` CLI flags, socket/inbox wire protocol, and all existing Trellis CLI commands/options.
- Execute campaigns one at a time in order `#1 -> #2 -> #3 -> #4`; do not start blocked children concurrently.
- Do not modify `docs-site` or release manifests unless directly required by an individual child campaign.
- Existing unrelated untracked files in `Trellis` (`.idea/`, `.trellis/workspace/tangtaizong/`, `pi-agy-workflow-review.md`) remain untouched unless explicitly scoped by a child task.
