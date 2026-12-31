# `trellis update` — Plan Composition, Flags, Triggers & Apply Phase

## Update Plan Composition

### 1. Collect bundled templates

`commands/update.ts:collectTemplateFiles` is the single place that produces the "what should be on disk" snapshot. Sources, in order:

| Source | Where the bytes come from |
|---|---|
| Python scripts under `.trellis/scripts/` | `templates/trellis/index.ts:getAllScripts` |
| `.trellis/config.yaml` | `templates/trellis/index.ts:configYamlTemplate` |
| `.trellis/.gitignore` | `templates/trellis/index.ts:gitignoreTemplate` |
| `.trellis/workflow.md` | `templates/trellis/index.ts:workflowMdTemplate` (whole-file hash-gated, see below) |
| Root `AGENTS.md` | `commands/update.ts:buildAgentsMdTemplate` (managed-block merge) |
| Per-platform files | `configurators/index.ts:collectPlatformTemplates` for each detected platform via `configurators/index.ts:getConfiguredPlatforms` |
| `.claude/settings.json` `statusLine` | preserved through `commands/update.ts:preserveExistingClaudeStatusLine` |

The bundled `.trellis/.gitignore` rules are added only when `.trellis/` is a real directory and the ignore path is absent or a regular file. A symbolic-link workflow directory, symbolic-link ignore file (including a dangling link), or other non-regular ignore path is preserved; the additive update must not follow it and write into an unrelated target. This guard applies to the ignore-file addition, without changing other template ownership policies.

Platforms are auto-discovered by directory existence in `cwd`. There is one exception: if `commands/update.ts:needsCodexUpgrade` returns true (legacy Trellis tracked `.agents/skills/` but no `.codex/` exists yet), `commands/update.ts:update` passes `extraPlatforms: new Set(["codex"])` to force Codex template collection so the upgrade can create `.codex/`.

After collection, `collectTemplateFiles` runs two final passes:

1. `update.skip` filtering via `commands/update.ts:loadUpdateSkipPaths` — drops paths matching the `update.skip` list in `.trellis/config.yaml`. **Bypassed** when the update is a breaking release with `recommendMigrate` (`breakingBypass`); see "Migration Trigger Semantics".
2. `configurators/shared.ts:replacePythonCommandLiterals` is applied to every value so init-time and update-time bytes are byte-identical on the same OS. This is the load-bearing step that keeps idempotency working — see Common Pitfalls.

### 2. Whole-file workflow.md update and AGENTS.md managed-block merge

These two runtime-facing files have different update contracts:

- **`.trellis/workflow.md`** stays on the normal whole-file template path. `collectTemplateFiles` inserts the bundled `workflowMdTemplate`; `analyzeChanges` decides whether to auto-update, prompt, skip, or create `.new` by comparing the current file hash with `.trellis/.template-hashes.json`. Do not partially merge only `[workflow-state:*]` blocks.
- **`AGENTS.md`** (`commands/update.ts:buildAgentsMdTemplate`) merges only the `<!-- TRELLIS:START -->`…`<!-- TRELLIS:END -->` region via `commands/update.ts:replaceTrellisManagedBlock`; if no markers exist, the template managed block is appended. The legacy untracked-hash whitelist `LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES` lets a pristine pre-tracking AGENTS.md auto-update without a "modified by you" false positive (see `commands/update.ts:isKnownUntrackedTemplate`).

Why workflow is whole-file: `.trellis/workflow.md` is parsed by `get_context.py`,
`workflow_phase.py`, SessionStart strippers, and per-turn workflow-state hooks.
Runtime-significant headings and platform markers live outside
`[workflow-state:*]` blocks. Updating only tag blocks can make breadcrumbs
current while leaving stale phase or platform routing sections behind.

Non-native workflow variants selected through `trellis workflow --template` or
`trellis init --workflow` are deliberately removed from
`.trellis/.template-hashes.json`. That makes `trellis update` classify the file
as user-managed instead of auto-updating it back to bundled native workflow.

### 3. Analyze on-disk state

`.trellis/.gitignore` uses an additive merge: prepend only missing positive
bundled patterns, then retain the existing rule/comment bytes. A UTF-8 BOM
remains at the beginning of the file so Git still parses the first user rule.
Existing custom rules,
comments, and later negations keep their meaning.
When existing rules contain negations, missing directory rules use a recursive
contents rule with a directory traversal exception instead of excluding the
parent. This keeps direct, nested, basename, and glob exceptions effective while other
files in that directory remain ignored. Slashless directory patterns retain basename matching at every depth by adding a
`**/` prefix to both generated traversal rules. The equivalent generated contents rule
is recognized on later updates, so the merge remains idempotent.
The exact merged result is safe to auto-update even when the ignore file has no
tracked hash. Normal
`update.skip` filtering and dry-run behavior still apply. Repeated updates add
no duplicate patterns. Ignore content is not passed through Python command
replacement, which would alter user comments or patterns on Windows.
Apply the canonical skip matcher before reading the existing ignore file;
an excluded unreadable path must not break a dry run.

For example, upgrading an untracked pre-#633 ignore file adds `hooks.local.json`
without a false modified-file conflict. An explicit user `!hooks.local.json`
still wins over the prepended default. Regressions cover ordinary confirmation,
custom rules/negations, idempotence, dry-run, and skipped paths.

`commands/update.ts:analyzeChanges` walks every entry in the templates map and produces a `ChangeAnalysis`:

| Bucket | Condition |
|---|---|
| `newFiles` | template has it; disk doesn't; no stored hash |
| `userDeletedFiles` | template has it; disk doesn't; **stored hash exists** → respect deletion, do not re-add |
| `unchangedFiles` | disk content === template content |
| `autoUpdateFiles` | disk differs from template; stored hash matches current content (or known-untracked AGENTS.md) → user did not edit; safe to write |
| `changedFiles` | disk differs from template; stored hash absent or stale → user edited; needs decision |

This bucketing is the basis for both the printed plan and the write phase.

---

## Flags Semantics

### `--dry-run`

Runs the full pipeline up to and including the printed plan and breaking-change banner, then returns before the `Proceed?` confirm. No file writes, no backup, no version bump. Combines safely with `--migrate`: `commands/update.ts:update` allows the migration plan to be printed but stops before `executeMigrations` runs. See `update.integration.test.ts > #2 dry run makes no file changes even when changes exist` and `> #23 breaking-change gate allows --dry-run without --migrate`.

### `--force` / `-f`

Three meanings, all in this single flag:

1. **Conflict resolution** (`commands/update.ts:promptConflictResolution`): for every entry in `changedFiles`, choose `overwrite` without asking.
2. **Migration mode** (`commands/update.ts:executeMigrations`): for every `confirm`-bucket migration, treat as `rename`/`delete` (no inline `.backup`). The full snapshot under `.trellis/.backup-<timestamp>/` is the only safety net in this mode — see `update.integration.test.ts > #26 rename-anyway does NOT leave an inline .backup`.
3. **Final confirm** (`commands/update.ts:update`): skip the global `Proceed?` prompt. This is what makes `trellis update --force --migrate` viable for CI / scripted upgrades.

### `--skip-all` / `-s`

Mirror of `--force` for the "leave my edits alone" intent: `changedFiles` are skipped; modified `confirm` migrations are skipped (you'll see them flagged on the next update until cleaned up manually). Also skips the final confirm.

### `--create-new` / `-n`

For changed files only — writes `<path>.new` next to the original. Migrations are not affected. Tip lines at the end of `update()` remind users to merge `.new` files manually.

### `--allow-downgrade`

Permits `cliVersion < projectVersion`. Without it, `update()` exits early with a help message. With it, the warning still prints, then the pipeline runs as if upgrading. Migrations between the two versions are not "applied in reverse" — `getMigrationsForVersion` always walks low→high (see `migrations.md`), so a downgrade with file changes is best-effort and the user has to clean up manually. There is no migration task generation on downgrade.

### `--migrate`

Opt-in to apply file migrations (renames/deletes/dir renames). Without it: migrations are listed in the plan but not executed; a "Tip: Use --migrate" hint prints. With it:

1. `commands/update.ts:executeMigrations` runs on the classified plan.
2. The hardcoded 0.2.0 `traces-*.md → journal-*.md` rename runs via `commands/update.ts:renameTracesToJournal(workspaceDir)` (workspace/<dev>/ pattern walk; cannot live in the manifest because the path includes a variable developer slug). It never overwrites: if the `journal-*.md` target already exists, that file is left as-is and reported back in a `skipped` list instead of being renamed over — `.trellis/workspace/` is outside the backup snapshot, so an overwrite there would be unrecoverable. See [Filesystem Safety § 3](../filesystem-safety.md).

`safe-file-delete` migrations are independent of `--migrate` — they always run when their hash gate passes (see Apply Phase). A historical deletion is ignored when its path is present in the current template snapshot: current template ownership takes precedence if a later release intentionally restores a retired path. Rationale in `migrations.md`.

### Tag flag (`--tag <beta|rc|latest>`)

There is no `--tag` flag on `trellis update` today. Version selection is implicit: `update()` always uses the version of the installed CLI (`constants/version.ts:VERSION`). Users who want a specific CLI channel should run `trellis upgrade --tag beta` (or `latest` / `rc`) first, then run `trellis update`. The npm-version check in `commands/update.ts:getLatestNpmVersion` only looks at the `latest` dist-tag and is purely advisory ("⚠️ Your CLI is behind npm").

---

## Migration Trigger Semantics

### Pending migrations

`commands/update.ts:update` calls `migrations/index.ts:getMigrationsForVersion(projectVersion, cliVersion)` to get the migration set, then merges in **orphaned migrations** — items whose source still exists and target doesn't, regardless of version range. Orphans show up when a previous update bumped `.trellis/.version` but a migration was skipped or interrupted; they get added to `pendingMigrations` so the next `--migrate` cleans them up.

Migration state is then run through `commands/update.ts:classifyMigrations` against current hashes and templates:

| Class | Trigger |
|---|---|
| `auto` | source unmodified, target free or matches template |
| `confirm` | source modified by user (hash mismatch) |
| `conflict` | both source and target exist with user content |
| `skip` | source missing, path is `PROTECTED_PATHS`, or (see below) an unowned `rename-dir` source |

`rename-dir` has an extra ownership gate when the target is absent: `commands/update.ts:dirHasManifestEntries(item.from, hashes)` must find at least one manifest-tracked file under that source directory before it lands in `auto`. If the manifest has no record of the directory — e.g. a user's own `.windsurf/` editor config that merely shares a path with a retired Trellis platform dir — the item goes to `skip` instead, even under `--force` (skip never executes). See [Filesystem Safety § 2–3](../filesystem-safety.md) for the rationale and the other ownership/backup gates it's modeled after.

Sorting before execution is by `commands/update.ts:sortMigrationsForExecution`: deeper `rename-dir` first, then other `rename-dir`, then `rename` / `delete`. Critical for nested directory renames — without depth ordering, a parent move would leave child entries pointing at a dead source.

### The breaking-change gate

This is the safety mechanism that prevents accidental half-migration across a major version. In `commands/update.ts:update`, after `classifyMigrations`:

```text
if (pendingMigrationCount > 0
    && !options.migrate
    && !options.dryRun
    && cliVsProject > 0
    && projectVersion !== "unknown"
    && metadata.breaking
    && metadata.recommendMigrate)
  → process.exit(1)
```

Why hard-fail: the alternative path silently bumps `.trellis/.version` on success, leaving deprecated files orphaned next to the new architecture forever. The user has no signal that something went wrong until much later, when `update` re-flags the same orphan list every release.

Hard-fail conditions, all of which must be true:

- there is real migration work pending (excluding `safe-file-delete`)
- `--migrate` was not passed
- `--dry-run` was not passed (preview is always allowed)
- the upgrade is a real upgrade (not same-version, not downgrade)
- the version range crosses at least one manifest with both `breaking: true` AND `recommendMigrate: true`

Tested in `update.integration.test.ts > #22 breaking-change gate exits 1 when --migrate is missing`, `> #23 ... allows --dry-run`, `> #24 ... allows --migrate to proceed`.

### `breakingBypass` for `update.skip`

When the breaking-change gate fires AND `--migrate` is set, `commands/update.ts:update` computes `breakingBypass = true` and threads it into `collectTemplateFiles` and `collectSafeFileDeletes`. The bypass causes `update.skip` to be ignored for both new template writes AND `safe-file-delete` cleanup.

Rationale: honoring `update.skip` during a breaking upgrade leaves the project permanently half-migrated — old deprecated files persist under skip-protected paths while new commands never land. The hash check in `safe-file-delete.allowed_hashes` is still the safety net (user-customized files still skip with a "skip-modified" reason). User customizations to non-deprecated files are still guarded at write time by the per-file conflict prompt.

---

## Apply Phase

Order of operations in `commands/update.ts:update` (after the `Proceed?` confirm, when not dry-run):

1. **Backup** — `commands/update.ts:createFullBackup` snapshots every `BACKUP_DIRS` (= `configurators/index.ts:ALL_MANAGED_DIRS`) entry plus `BACKUP_FILES` (= `AGENTS.md`) into `.trellis/.backup-<ISO-timestamp>/`. `commands/update.ts:shouldExcludeFromBackup` filters out previous backups, `node_modules/`, user-data dirs (`workspace/`, `tasks/`, `spec/`, `backlog/`, `agent-traces/`), and platform-native worktree dirs (`/worktrees/`, `/worktree/`). Symlinks (and Windows directory junctions) are never followed in `commands/update.ts:collectAllFiles` — a junction to an ancestor would loop forever.

2. **Migrations** (only if `--migrate`) — `commands/update.ts:executeMigrations` runs `auto` items first (sorted by depth), then `confirm` items via `commands/update.ts:promptMigrationAction` (or `--force` / `--skip-all` short-circuits). Default action for prompts is `backup-rename`: leaves `<new-path>.backup` of the user's modified content alongside the rename, so users can diff inline without digging through the snapshot. Hash tracking is updated via `utils/template-hash.ts:renameHash` / `removeHash`. Empty source dirs are pruned by `commands/update.ts:cleanupEmptyDirs` (gated by `configurators/index.ts:isManagedPath` + `isManagedRootDir` — never deletes managed roots themselves, never crosses into unmanaged paths). After regular migrations, the hardcoded `traces-*.md → journal-*.md` workspace walk (`commands/update.ts:renameTracesToJournal`) runs; files whose journal target already exists are skipped (not overwritten) and printed as a yellow "Kept ... its journal target already exists" warning.

3. **`safe-file-delete`** — `commands/update.ts:executeSafeFileDeletes` deletes files in the `delete` action bucket (hash matched, not protected, not in `update.skip` unless bypassed), removes their hash entries, and prunes empty parent directories. `commands/update.ts:collectSafeFileDeletes` first excludes paths owned by the current template snapshot so historical cleanup cannot conflict with a reintroduced template. `migrations.md` covers the full classification matrix.

4. **New file writes** — straight `mkdir -p` + `writeFileSync`. `.sh` and `.py` get `chmod 755`.

5. **Auto-update writes** — same as new files, but the file already exists.

6. **Conflict resolution** — for every `changedFiles` entry, call `commands/update.ts:promptConflictResolution`. The `applyToAll` carrier object captures `[a]` / `[s]` / `[n]` "Apply to all" choices so the user only has to decide once for a batch of similar prompts. Result is `overwrite` (write + chmod), `skip` (no-op), or `create-new` (write `<path>.new`).

7. **`configSectionsAdded`** — only on real upgrades (`cliVsProject > 0`, `projectVersion !== "unknown"`). `commands/update.ts:applyConfigSectionsAdded` walks entries from `migrations/index.ts:getConfigSectionsAddedBetween`, dedupes by `file::sentinel`, skips any whose sentinel is already present in the user's file (idempotent), and appends the named section extracted via `commands/update.ts:extractConfigSection`. This is the only path that can grow `.trellis/config.yaml` without going through the conflict prompt — by design, since users routinely edit other parts of `config.yaml` (`session_commit_message`, `packages`, etc.) and a hash-mismatch overwrite would either lose those edits (`y`) or starve the project of new sections (`n`). See `migrations.md` § `configSectionsAdded` for the schema.

8. **Version stamp** — `commands/update.ts:updateVersionFile` writes `cliVersion` to `.trellis/.version`.

9. **Hash refresh** — every newly-written file (`newFiles`, `autoUpdateFiles`, overwritten `changedFiles`, plus any `missingAgentsMdHash` entry from `collectMissingAgentsMdHash`) gets its hash recomputed and saved via `utils/template-hash.ts:updateHashes`. `.new` copies and skipped files do NOT get their hash updated — the original file's recorded hash continues to drive the next-update conflict decision.

10. **Migration task creation** — only when the upgrade crosses a manifest with `breaking: true` AND a non-empty `migrationGuide` (collected via `migrations/index.ts:getMigrationMetadata`). `update()` writes `.trellis/tasks/<MM-DD>-migrate-to-<cliVersion>/` containing `task.json` (built via `utils/task-json.ts:emptyTaskJson`) and `prd.md` listing every guide and AI-instruction block. Skipped if the directory already exists. Assignee is read from `.trellis/.developer` via the strict `name=<value>` regex — DO NOT change this to a raw `.trim()` (see Common Pitfalls).

11. **End-of-run banners** — breaking-change banner and `--migrate` recommendation are intentionally printed last so they don't scroll off screen on long updates.

---


### Shadowed Legacy Skill Cleanup (2026-12-31)

- `commands/update-legacy-skills.ts:collectShadowedLegacySkills` cleans unmodified `trellis-*`
  directories under both `.agent/skills/` (Antigravity, including legacy `trellis-spec-bootstarp`)
  and `.pi/skills/` (Pi) whenever templates manage `.agents/skills/trellis-*`.
- Never follows symlinks, skips `update.skip` paths, and skips directories with modified tracked
  files or untracked user files.
