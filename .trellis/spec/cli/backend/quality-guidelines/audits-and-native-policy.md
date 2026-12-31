# Quality Guidelines — Deprecation Audits, Routing Audits & Native Policy

## Schema Deprecation: Audit ALL Writers, Not Just the Creator

**Trigger**: Removing a field from a persisted schema (e.g. `task.json`, migration manifests, config files).

**Common mistake**: Remove the field from the creator (`cmd_create` / init) and the reader (normalize / load), but forget that **other writers** (hooks, triggers, sub-processes) still re-populate the field on every event. Net effect: field "deprecated" in docs, but still appears in newly-written files — you've declared a cleanup but haven't executed it.

### Scope / Trigger
- Any commit that removes a field from a schema struct or JSON output.
- Trigger is independent of whether the reader still tolerates the field.

### Audit Contract
Before landing the removal, produce a writer inventory:

```bash
# Find every place that writes the field (not just the schema definition)
grep -rn "<field_name>" --include="*.py" --include="*.ts" --include="*.js" .
```

Classify each hit:

| Kind | Example | Action |
|------|---------|--------|
| **Schema / creator** | `task_store.cmd_create`, `@mindfoldhq/trellis-core/task:emptyTaskRecord` (re-exported by `utils/task-json.ts:emptyTaskJson` for legacy CLI call sites) | Drop field from output |
| **Writer / updater** | `inject-subagent-context.py:update_current_phase`, OpenCode plugin equivalent | **Drop the write call OR delete the function entirely** |
| **Reader / getter** | `tasks.py:load_task` (defaults via `data.get("field", default)` on `TaskInfo`) | Keep with tolerance default (`data.get("field", null)`) — handles legacy files |
| **Docs / comments** | spec, README, PRDs | Update references |
| **Tests** | Assertions on field presence | Flip to "must NOT contain field" |

### Validation & Error Matrix
| Condition | Expected behaviour |
|-----------|-------------------|
| Fresh task: field present in `task.json` | ❌ regression — writer missed |
| Old task still has field | ✅ tolerated (reader defaults) |
| Two runs of the same lifecycle op | ✅ field never re-appears |

### Tests Required
- **Writer regression**: call creator → assert field NOT in output. Example: `test task.py create does NOT write legacy current_phase / next_action`.
- **Writer-after-event regression**: simulate the downstream event that historically re-wrote the field (e.g. spawn sub-agent → hook fires) → re-read file → assert field still absent.
- **Reader compatibility**: mock a legacy file containing the field → assert reader does not raise.

### Wrong vs Correct
#### Wrong — cleanup only touches the creator
```python
# task_store.cmd_create — dropped current_phase
task_data = {"status": "planning", ...}  # current_phase removed
```
```python
# inject-subagent-context.py — still writes it on every spawn
def update_current_phase(task_dir, subagent_type):
    task = read_json(task_dir / "task.json")
    task["current_phase"] = next_phase(...)  # ← re-populates deprecated field
    write_json(task_dir / "task.json", task)
```
Net: after the first `implement` spawn, `task.json` contains `current_phase` again. Deprecation undone silently.

#### Correct — delete every writer, or route through a single entry point
Option A: delete the writer function.
```python
# inject-subagent-context.py
# (update_current_phase + its call removed; the hook no longer writes phase)
```
Option B: keep the writer but have it stop emitting the field.
```python
def update_task_state(task_dir, subagent_type):
    task = read_json(task_dir / "task.json")
    task["last_subagent"] = subagent_type  # new field
    # current_phase not written
    write_json(task_dir / "task.json", task)
```

### Why
A field is "gone" only after every code path that could produce it is removed. Silently leaving ghost writers makes the deprecation non-executable and forces future readers to keep supporting the field forever.

### Case Study (2026-04-22): `current_phase` / `next_action` drift across 4 writers + type declaration

The task `04-21-task-schema-unify` ran a retroactive audit on the 0.5.0-beta.0 deprecation of `current_phase` / `next_action` and found **four** drift modes that the original cleanup missed, across **both TypeScript and Python**:

| # | Location | Drift mode | Why the first audit missed it |
|---|----------|------------|-------------------------------|
| 1 | `packages/cli/src/commands/init.ts` (`interface TaskJson` + `getBootstrapTaskJson`) | Divergent 17-field TS interface + inline object literal | Audit grepped for field names, but this writer omitted them rather than writing them — it silently diverged in shape, not content |
| 2 | `packages/cli/src/commands/update.ts` (migration-task inline literal) | Inline TS object still wrote `current_phase: 0` + `next_action: [...]` | Writer lives in a language the original Python-focused audit skipped |
| 3 | Historical `create_bootstrap.py` script (removed in 0.5.0-beta.9) | Orphan Python CLI — its own 13-field shape incl. structured subtasks | Was not invoked by any command and was shipped as a dead template. It is now removed by hash-verified migration, but remains part of the case study because it explains why shipped-but-unused files count during schema audits |
| 4 | `.trellis/scripts/common/types.py` — `TaskData` TypedDict declared `current_phase: int` + `next_action: list[dict]` | **Type-declaration writer**: no runtime code produces the field, but readers that annotate `TaskData` get IDE autocomplete for ghost fields, and code reviewers see "valid field" | A TypedDict is technically a declaration, not a writer — but to the reader-side contract, it IS a writer of expectations |

**Three lessons added to the audit discipline**:

1. **Cross-language grep**: when a field is removed, grep must span `.py`, `.ts`, `.js`, AND `.json` (migration manifest changelogs can leak field names that get copy-pasted). Restrict by `--include="*.py" --include="*.ts"` plus checking manifest `.json` files.
2. **Shipped-but-unused code counts**: any file enumerated in a template registry (`packages/cli/src/templates/trellis/index.ts`, `templates/markdown/index.ts`) is a writer of user expectations even if no command invokes it. Orphan = still writes.
3. **Type declarations count as writers of the reader-side contract**: a TypedDict / TS interface that still declares the deprecated field misleads consumers the same way a runtime writer does. Prune declarations in the same PR as runtime writers.

**Consolidation outcome**: the canonical TypeScript task shape now lives in
`@mindfoldhq/trellis-core/task` as `TrellisTaskRecord` +
`emptyTaskRecord(overrides)`. `packages/cli/src/utils/task-json.ts` only
re-exports those under the legacy `TaskJson` / `emptyTaskJson` names for CLI
call sites. Both `init.ts` and `update.ts` route through that shared factory.
The audit set for future schema changes is now: canonical Python `cmd_create`
(runtime) + core `TrellisTaskRecord` / `emptyTaskRecord` (TS schema + factory) +
CLI `utils/task-json.ts` re-export users (bootstrap + migration) + `TaskData`
TypedDict (Python declaration).

---


## Routing Fixes: Audit ALL Entry Paths Before Claiming a Fix Is Complete

**Trigger**: Modifying any decision/dispatch logic in a command that has multiple entry paths into the same downstream behavior — `trellis init` (handleReinit fast-path + main dispatch), `trellis update` (force vs interactive), or any function with early-return guards above the change point.

**Common mistake**: Patch the dispatch you grepped for, manually verify on one fixture, ship. The other entry path stays broken because (a) it short-circuits before reaching your fix, (b) the manual fixture happened to use a flag combination that bypassed the unfixed path, and (c) the test you wrote also used that convenient bypass flag.

### Scope / Trigger
- Any change inside a function that contains an early-return guard like `if (!isFirstInit && !options.force && !options.skipExisting) { ...; return; }` followed by additional dispatch logic later.
- Any change to a "create X if conditions hold" branch where another sibling function makes the same kind of decision.
- Bug-fix work where the user reported one specific flag combination — assume there are other combinations that hit the same defect via a different path.

### Audit Contract

Before landing the fix, produce an entry-path inventory:

```bash
# Find every call site / branch that can produce the buggy outcome
rg -n "createBootstrapTask|createJoinerOnboardingTask" packages/cli/src/commands/init.ts
rg -n "if \(!options\.force.*return|reinitDone|return true.*//.*handled" packages/cli/src/commands/init.ts
```

For each entry path, record:

| Entry path | Reaches your fix? | Flag combination required to enter it | Flag combination that *bypasses* it |
|------------|-------------------|---------------------------------------|-------------------------------------|
| Path A: `init()` main dispatch | yes (your fix is here) | `--force` or `--skip-existing` (skips reinit) | (always reachable when entered) |
| Path B: `handleReinit` early return | **no** | none of force / skipExisting / first-init | `--force` or `--skip-existing` |

If any entry path doesn't reach the fix, you have two options:

1. **Extend the fix** so all paths funnel into the same logic (e.g. relax the guard at the early-return so the case you care about falls through to the patched dispatch).
2. **Patch each path individually** — only when funneling is structurally infeasible.

Funneling is preferred: it eliminates the class of bug, not just the instance.

### Tests Required
- **One test per entry path**, asserting the fix's effect using the exact flag combination that selects that path.
- A test that uses a "convenience" flag (`force: true`) to bypass an entry-path guard does NOT cover that entry path — it covers the bypass route. See `cli/unit-test/conventions.md` → "Bug-Fix Tests Must Reproduce Reported Flag Combination".
- After landing, re-build the CLI and run the user's exact reported command on a fixture. If you can't reproduce the bug pre-fix on that fixture, your repro is wrong, not the fix.

### Wrong vs Correct

#### Wrong — patch only the dispatch you noticed, test with a flag combination that bypasses the unpatched path

```typescript
// init.ts — main dispatch only
if (isFirstInit || tasksEmpty) {
  createBootstrapTask(...);
} else if (!hadDeveloperFileAtStart) {
  createJoinerOnboardingTask(...);
}

// handleReinit — UNCHANGED, still mis-routes empty-tasks recovery to joiner
async function handleReinit(...) {
  // ... no tasksEmpty check ...
  if (!hadDeveloperFileBefore) createJoinerOnboardingTask(...);
}

// Guard at the top of init() — UNCHANGED
if (!isFirstInit && !options.force && !options.skipExisting) {
  await handleReinit(...);  // ← user's `--yes` alone enters here, never reaches the fix
}
```

```typescript
// Test that "passes" while bug is still live
it("empty tasks/ → bootstrap", async () => {
  await init({ yes: true, user: "alice", force: true });  // ← force bypasses handleReinit
  expect(...).toBe(true);  // green, but only because force routed around the bug
});
```

Net: ship lands with the user's exact command (`trellis init -u alice --codex --yes`) still broken.

#### Correct — make all entry paths converge, test each path

```typescript
// init.ts — relax the guard so empty-tasks recovery never enters reinit
const tasksEmptyEarly =
  !fs.existsSync(tasksDirEarly) || fs.readdirSync(tasksDirEarly).length === 0;
if (
  !isFirstInit &&
  !options.force &&
  !options.skipExisting &&
  !tasksEmptyEarly
) {
  await handleReinit(...);
}
// Main dispatch handles all empty-tasks cases uniformly
```

```typescript
// Two tests: one per entry path, neither uses the bypass flag to dodge work
it("#2b empty tasks/ + --yes alone → bootstrap (reported case)", async () => {
  await init({ yes: true, user: "alice" });  // exactly the user's command
  ...
});
it("#2c empty tasks/ + --yes --force → bootstrap (force path)", async () => {
  await init({ yes: true, user: "alice", force: true });
  ...
});
```

### Why

Multi-entry dispatch is a structural force-multiplier for bugs: every entry path is a separate opportunity for the original defect to manifest, and the cost of missing one is "the user re-files the same issue with slightly different flags." Auditing each entry path takes 5 minutes; missing one costs a release cycle.

### Case Study (2026-04-30): issue #204 `--yes` + bootstrap recovery

The first commit (`346003d`) added a `tasksEmpty` fallback only in `init()`'s main dispatch. It made the `--yes` log line correct, made `--force --yes` recover bootstrap, and added a passing test (`#2b` with `force: true`). It did NOT fix the user's literal reported command — `trellis init -u <name> --codex --yes` — because that command goes through `handleReinit` (defined at `init.ts:740`, called at `init.ts:1081`), which short-circuits before reaching the patched dispatch. Caught by `trellis-check` sub-agent doing a live CLI repro on the dist build. Fixed in `589f753` by adding `!tasksEmptyEarly` to the reinit guard, plus splitting the test into `#2b` (no force, reported case) and `#2c` (with force, parity check).

---

## Native dependency policy

### Cautionary tale — 0.6.0-beta.3 → 0.6.0-beta.4 emergency revert

0.6.0-beta.3 added `better-sqlite3` (a native C++ binding) to read OpenCode 1.2+ session storage, which switched from JSONL to SQLite. On Windows + China network, the failure cascade was:

1. `prebuild-install` tries to download a prebuilt binary from the GitHub releases CDN.
2. CDN times out (China network reliability for `github.com/.../releases/download/...` is poor).
3. `node-gyp` source-build fallback kicks in.
4. Source build needs Visual Studio 2017+ Build Tools, which most Windows users don't have installed.
5. Install fails — **`trellis` itself can no longer be installed at all**.

Time to detect: ~4 hours after publish. Fix: emergency revert in 0.6.0-beta.4 (removed `better-sqlite3`, marked the OpenCode 1.2+ SQLite reader as degraded with a soft-degrade fallback). The OpenCode SQLite section in `commands-mem.md` is now a stub describing the degraded state.

The lesson: **a native dep that fails to install fails the entire CLI**, not just one feature. For a productivity tool, that tradeoff is unacceptable unless the perf benefit is dramatic and unreplaceable.

### Rules

#### 1. Avoid native deps in the trellis CLI by default

Trellis is a productivity / scaffolding tool. Install reliability across all OS / network conditions matters more than per-call perf. The default answer to "should we add this native dep?" is **no**.

#### 2. If absolutely needed, use `optionalDependencies` + soft-degrade

Place the dep under `optionalDependencies` (not `dependencies`) so install never hard-fails on it. Wrap every load site in a try/catch with a clear "feature unavailable" stderr hint:

```typescript
let nativeReader: NativeReader | null = null;
try {
  // Dynamic import keeps install-time failure away from the load barrel
  nativeReader = (await import("better-sqlite3")).default as NativeReader;
} catch {
  process.stderr.write(
    "[trellis] OpenCode 1.2+ SQLite session reader unavailable " +
    "(better-sqlite3 not installed). Falling back to JSONL-only mode.\n"
  );
}

if (nativeReader) {
  // Use native path
} else {
  // Soft-degrade: degraded but functional output
}
```

Cross-reference: future native-dep additions should mirror the soft-degrade pattern used by `commands/mem.ts:opencodeListSessions` (on the `feat/v0.6.0-beta` branch). When the native reader is unavailable, the function returns degraded but non-empty output rather than throwing.

#### 3. Test on Windows + restricted network before shipping

Even when a prebuild exists for the target platform, the GitHub releases CDN is unreliable from China and other constrained networks. The node-gyp source-build fallback then requires C compiler tooling that users typically don't have (MSVC on Windows, Xcode CLT on macOS, build-essential on Linux).

Required pre-ship matrix for any native dep:

| Environment | What to verify |
|---|---|
| Windows (clean VM, no VS Build Tools) + China-route network | `pnpm install` succeeds; CLI starts without the feature |
| macOS (clean, no Xcode CLT) | Install succeeds; falls back gracefully |
| Linux (Alpine / minimal Docker) | Install succeeds; musl vs glibc prebuild matches |

#### 4. Decision framework

A native dep is justified only when **both** are true:

- The perf benefit is **dramatic** (orders of magnitude, not 2-3x) AND unreplaceable in pure JS / WASM.
- Shell-out to a system tool (`sqlite3`, `ffmpeg`, etc.) is not viable — usually because the system tool isn't standard across target platforms or per-call dispatch overhead is prohibitive.

If only one is true, pick a non-native alternative.

#### 5. Alternative ladder (in preference order)

| Option | Install risk | Perf | Notes |
|---|---|---|---|
| Pure JS | none | baseline | Always the first choice. Most CLI workloads are I/O-bound, not CPU-bound. |
| WASM bundle | none (one-time bundle size cost ~1-2 MB) | ~1.5-3x slower than native, usually fine | E.g. `sql.js` for SQLite reads. Bundled at build time, no install-time fetch. |
| Shell out to system CLI | low (Windows-PATH / "is it installed" risk) | per-call dispatch overhead | Zero install deps, but introduces "is sqlite3 / ffmpeg on PATH?" branching. Acceptable when the tool is broadly assumed present. |
| `node:sqlite` etc. (Node built-ins) | none | native | Once these graduate from experimental in Node LTS, they become the preferred path. As of Node 22 LTS, `node:sqlite` is still experimental — track upstream. |
| Native dep + `optionalDependencies` + soft-degrade | medium (still fails to install on a non-trivial fraction of Windows users) | native | Last resort. Only when steps 1-4 are ruled out and the soft-degrade path is genuinely usable. |

#### 6. Audit checklist when adding any native dep

Before merging a PR that adds a native dep:

- [ ] Is it under `optionalDependencies` (not `dependencies`)?
- [ ] Is every load site wrapped in try/catch with a stderr hint?
- [ ] Does the soft-degrade path produce useful output, or does it just throw with a different message?
- [ ] Has install been tested on a clean Windows VM without VS Build Tools, behind a China-route proxy?
- [ ] Is the perf benefit measured (not assumed) and dramatic?
- [ ] Has the WASM alternative been benchmarked and rejected with numbers?
- [ ] Does the spec / PR description state which alternative ladder rungs were considered and why each was rejected?

If any answer is "no", the dep doesn't ship.

---


## DO / DON'T

### DO

- Declare explicit return types on all functions
- Use `const` by default
- Use `??` for default values
- Use `?.` for optional access
- Define interfaces for structured data
- Prefix unused parameters with `_`

### DON'T

- Don't use `any` type
- Don't use non-null assertion (`x!` operator)
- Don't use `var`
- Don't use `||` for default values (use `??`)
- Don't leave implicit return types
- Don't ignore ESLint or TypeScript errors
