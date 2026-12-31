# `trellis uninstall` Command

Source: `packages/cli/src/commands/uninstall.ts` (shared planner/executor: `packages/cli/src/utils/managed-removal.ts`).

Removes every Trellis-written file, scrubs registered mixed-ownership config files in place, deletes `.trellis/`, and prunes empty managed directories without touching user-authored neighbors.

## Core Contract

- **Manifest is authoritative.** `.trellis/.template-hashes.json` defines "what Trellis wrote." Files outside it are never touched, even inside `.claude/hooks/` or `.cursor/commands/`.
- **No user-modification gate.** Manifest-listed files are removed even if edited locally (unlike `trellis update`).
- **Two file classes.** Opaque files are unlinked; structured/mixed config files (`settings.json`, `hooks.json`, `package.json`, `config.toml`, `AGENTS.md`) pass through a scrubber and are deleted only when `fullyEmpty: true`. See `uninstall-scrubbers.md` for per-file rules.
- **`.trellis/` is removed unconditionally** once execution proceeds — no `--keep-tasks` or `--keep-config` flag. Pre-execution dirty-data guard protects uncommitted user data; see [Filesystem Safety § Destructive-op ownership / backup gate](./filesystem-safety.md).
- **Idempotent & best-effort.** Missing `.trellis/` exits 0 cleanly. Individual `unlink`/`rmdir` permission errors are swallowed so uninstall never aborts halfway; summary counts may under-report failures.

## Command & Pre-checks

```text
trellis uninstall [-y|--yes] [--dry-run]
```

- `-y, --yes`: skip confirmation. `--dry-run`: print plan only.
- No `--platform`, `--keep-config`, or `--force`: the manifest is a flat `Record<posixPath, sha256>` (shared dirs like `.agents/skills/` break prefix-matching). To drop one platform, edit `config.yaml` and run `trellis update`.
- `uninstall` is the sole export used by `cli/index.ts`; `UninstallOptions` mirrors the flags.
- Pre-checks: missing `.trellis/` → gray message, exit 0. Empty/missing/unreadable `loadHashes(cwd)` (`{}`) → red error, `process.exit(1)` (manual cleanup hint).

## Plan Composition (`utils/managed-removal.ts:buildManagedRemovalPlan`)

For each POSIX path in `hashes`:

1. Resolve `path.join(cwd, ...posixPath.split("/"))`.
2. Look up `buildStructuredFileSpecs()` (covered by `packages/cli/test/contracts/spec-invariants.test.ts`).
3. No spec match → `PlannedDeletion` (`missing: true` if absent on disk).
4. Spec match, missing on disk → `PlannedDeletion { missing: true }` (scrubber skipped).
5. Spec match, present → read and run `spec.scrub(content, deletedPaths)` where `deletedPaths` is all manifest POSIX paths for this uninstall:
   - `fullyEmpty: true` → `PlannedDeletion { missing: false }`.
   - Otherwise → `PlannedModification` with pre-computed `ScrubResult` and `reason`.

`removeTrellisDir` is unconditionally `true`. The shared planner supports `strictPaths: true` for `trellis ablate`; `uninstall` intentionally uses default compatibility mode (best-effort; strict containment, leaf-symlink, and malformed-mixed-file refusal belong to `trellis ablate`).

**Critical structured-file invariants:**
- `AGENTS.md` uses `scrubManagedMarkdownBlock` (markers exported from `update.ts`), stripping only `<!-- TRELLIS:START/END -->` and preserving surrounding user content; it must never fall through to plain unlink.
- Any new platform shipping a manifest-tracked structured config file MUST add a row to `buildStructuredFileSpecs` (or uninstall will unlink the whole file and destroy user keys). Per-file scrub rules live in `uninstall-scrubbers.md`.

### Confirmation & Dry Run

- `--dry-run`: print dry-run notice and return (no prompt/mutation/`process.exit`).
- `--yes`: skip prompt (Dirty-Data Guard still runs).
- Non-TTY (`!process.stdin.isTTY`) without `--yes` or `--dry-run`: exit non-zero instructing `--yes`/`--dry-run` (calls `readline.createInterface(...).close()` first).
- Interactive: `Continue? [Y/n]` (default `Y`); `n` prints cancel notice and returns with zero mutation.

## Execution (`utils/managed-removal.ts:executeManagedRemovalPlan`)

Five ordered phases (order improves partial-failure recovery):

1. **Modifications first:** `fs.writeFileSync` each `PlannedModification.result.content` so structured configs lose Trellis fragments before any script is deleted.
2. **File deletions:** `fs.unlinkSync` each non-missing `PlannedDeletion` (errors swallowed); collect each POSIX dirname into `deletedDirCandidates`.
3. **Remove `.trellis/`:** `fs.rmSync(trellisDir, { recursive: true, force: true })` (removes scripts, `spec/`, `tasks/`, `workspace/`, `.runtime/`, `config.yaml`, `.developer`, `.current-task`, `.template-hashes.json`).
4. **Prune empty managed sub-dirs:** call `cleanupEmptyDirs(cwd, dirPosix)` (re-exported from `commands/update.ts`) for each candidate. Note: `cleanupEmptyDirs` refuses to remove managed root dirs because `update` expects them to persist.
5. **Prune empty managed root dirs:** walk `ALL_MANAGED_DIRS` (excluding `DIR_NAMES.WORKFLOW`) sorted **deepest-first** by slash count; `rmdirSync` empty dirs and walk upward until non-empty or root (so `.agents/skills` empties before `.agents`).

Returns `{ deletedFiles, modifiedFiles, deletedDirs }`.

## `.trellis/` Handling & Dirty-Data Guard

`.trellis/` is deleted wholesale (no soft-uninstall mode; leftover `tasks/`/`spec/` would reference deleted scripts). The plan labels `WORKFLOW/` explicitly as deleting the entire directory including specs, task PRDs, journals, and memory.

`collectUncommittedTrellisData(cwd)` runs right after `renderPlan` (before dry-run exit and prompt). It runs `git status --porcelain -- .trellis/spec .trellis/tasks .trellis/workspace` (returns `[]` outside git or if `git` is unavailable).

- Any hit prints a red warning (up to 20 paths, then `… and N more`).
- **Interactive (no `--yes`):** warning only; prompt is the abort point.
- **`--dry-run`:** warning only, then returns before any fail-closed exit.
- **Scripted `--yes` (no `--dry-run`):** prints error and `process.exit(1)` *before* `executeManagedRemovalPlan`, unless `TRELLIS_ALLOW_DIRTY_UNINSTALL=1` (mirrors `utils/cwd-guard.ts` homedir-guard bypass).

## Boundaries & Pitfalls

**Will NOT do:** touch files outside `.template-hashes.json`; mutate user keys in structured configs; run `git add/commit/rm`; touch `~/.codex/config.toml` or other user-level configs; reverse migrations.

**If file X survived uninstall, check:** (1) was it in `.template-hashes.json`? (2) did permissions/AV block `unlink`? (3) did a scrubber leave non-empty user content?

**Common pitfalls:**
- *No per-platform uninstall* — use `config.yaml` edit + `trellis update`.
- *Missing scrubber row* — new structured config gets unlinked whole.
- *Empty root dirs left behind* — handled by Phase 5; preserve deepest-first sort.
- *Manifest drift* — manually deleted files simply report as skipped; no staleness gate.
- *Codex `[features] hooks = true` survives* — lives in user-level `~/.codex/config.toml`, never written by Trellis.
- *Hooks-JSON matching is last-token structural, not substring* — user hooks echoing a deleted path are preserved; see `uninstall-scrubbers.md`.

## Test Conventions

Use real tmpdirs (`beforeEach` chdir, `afterEach` restore + `rmSync`); never mock `fs`.
- `packages/cli/test/commands/uninstall.integration.test.ts`: absent `.trellis/`, missing manifest, `init claude+cursor → uninstall`, `--dry-run`, prompt `n`, modified manifest file removed, user neighbor preserved, `.claude/settings.json` user fields kept, empty managed dirs pruned, non-empty root kept.
- `packages/cli/test/commands/init-uninstall-overdelete.integration.test.ts` (`AGENTS.md` block scrub), `packages/cli/test/commands/uninstall-dirty-guard.integration.test.ts` (skips if `git`/`python3` absent), `packages/cli/test/utils/uninstall-scrubbers.test.ts` (pure scrubbers).

## Reference Symbols

| Symbol | Location |
|---|---|
| `uninstall`, `UninstallOptions`, `renderPlan`, `promptContinue`, `collectUncommittedTrellisData` | `commands/uninstall.ts` |
| `buildStructuredFileSpecs`, `buildManagedRemovalPlan`, `executeManagedRemovalPlan`, `StructuredFileSpec`, `ManagedRemovalPlan` | `utils/managed-removal.ts` |
| `loadHashes` | `utils/template-hash.ts` |
| `cleanupEmptyDirs` | `commands/update.ts` |
| `ALL_MANAGED_DIRS`, `isManagedRootDir` | `configurators/index.ts` |
| `DIR_NAMES.WORKFLOW` | `constants/paths.ts` |
| `TRELLIS_ALLOW_DIRTY_UNINSTALL` | `dirtyUninstallBypassEnabled` in `commands/uninstall.ts` |
| Scrubbers | `utils/uninstall-scrubbers.ts` (see `uninstall-scrubbers.md`) |
