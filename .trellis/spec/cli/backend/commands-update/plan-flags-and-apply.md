# `trellis update` — Plan Composition, Flags, Triggers & Apply Phase

## Plan Composition

`commands/update.ts:collectTemplateFiles` builds the target snapshot in order:

1. `.trellis/scripts/` (`templates/trellis/index.ts:getAllScripts`)
2. `.trellis/config.yaml` (`configYamlTemplate`)
3. `.trellis/.gitignore` (`gitignoreTemplate`)
4. `.trellis/workflow.md` (`workflowMdTemplate` — whole-file hash-gated)
5. Root `AGENTS.md` (`commands/update.ts:buildAgentsMdTemplate` — managed-block merge)
6. Per-platform templates (`configurators/index.ts:collectPlatformTemplates` for `getConfiguredPlatforms()`; plus `extraPlatforms: new Set(["codex"])` when `needsCodexUpgrade` is true)
7. `.claude/settings.json` `statusLine` preserved via `preserveExistingClaudeStatusLine`

Post-passes: `loadUpdateSkipPaths` (bypassed when `breakingBypass` is true) → `configurators/shared.ts:replacePythonCommandLiterals` (keeps init and update byte-identical on the same OS).

### `workflow.md` vs `AGENTS.md` vs `.trellis/.gitignore`

- **`.trellis/workflow.md`**: whole-file hash-gated template (never partial `[workflow-state:*]` merge — runtime headings/markers live outside those blocks). Non-native workflows (`trellis workflow --template` / `trellis init --workflow`) are removed from `.trellis/.template-hashes.json` so `update` treats them as user-managed.
- **`AGENTS.md`**: merges only `<!-- TRELLIS:START -->`…`<!-- TRELLIS:END -->` via `replaceTrellisManagedBlock` (appends if missing). `LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES` lets pristine pre-tracking files auto-update without false conflicts.
- **`.trellis/.gitignore`**: additive merge only when `.trellis/` is a real directory and the ignore path is absent or a regular file (never follow symlinks, dangling links, or non-regular files). Check `update.skip` BEFORE reading the file. Preserves UTF-8 BOM, custom rules, comments, and negations; prepends missing positive bundled patterns. When negations exist, missing directory rules emit a recursive contents rule + traversal exception (`**/` prefix for slashless patterns); equivalent rules are recognized idempotently. Do NOT run `replacePythonCommandLiterals` on ignore content. Untracked merged output auto-updates safely (`dry-run` and `update.skip` still apply).

### `ChangeAnalysis` (`commands/update.ts:analyzeChanges`)

| Bucket | Condition |
|--------|-----------|
| `newFiles` | in template, absent on disk, no stored hash |
| `userDeletedFiles` | in template, absent on disk, **stored hash exists** → respect deletion |
| `unchangedFiles` | disk === template |
| `autoUpdateFiles` | disk ≠ template, stored hash matches disk (or known-untracked `AGENTS.md`) |
| `changedFiles` | disk ≠ template, stored hash missing/stale → prompt or flag |

---

## Flags Semantics

| Flag | Behavior |
|------|----------|
| `--dry-run` | Prints plan + breaking banner (and migration plan with `--migrate`), returns before `Proceed?` — zero writes, no backup, no version bump |
| `--force` / `-f` | (1) `overwrite` all `changedFiles`, (2) apply `confirm` migrations without inline `.backup` (only `.trellis/.backup-<ts>/` protects), (3) skip final `Proceed?` |
| `--skip-all` / `-s` | Skip `changedFiles`, skip modified `confirm` migrations, skip final `Proceed?` |
| `--create-new` / `-n` | Write `<path>.new` for `changedFiles` (migrations unaffected) |
| `--allow-downgrade` | Permits `cliVersion < projectVersion`; warns and runs forward-only `getMigrationsForVersion` (best-effort, no reverse migration) |
| `--migrate` | Executes `executeMigrations` + hardcoded `0.2.0` `renameTracesToJournal(workspaceDir)` (never overwrites existing `journal-*.md`; `.trellis/workspace/` is outside backup — see [Filesystem Safety § 3](../filesystem-safety.md)). `safe-file-delete` is independent of `--migrate` and skips paths owned by the current template snapshot |

There is no `--tag` flag on `trellis update` (use `trellis upgrade --tag <channel>` first). `getLatestNpmVersion` checks `latest` only and is advisory.

---

## Migration Triggers & Breaking-Change Gate

`pendingMigrations` = `getMigrationsForVersion(projectVersion, cliVersion)` + orphaned migrations (`from` exists, `to` missing, regardless of version range).

| `classifyMigrations` | Condition |
|----------------------|-----------|
| `auto` | source unmodified, target free or matches template |
| `confirm` | source modified (hash mismatch) |
| `conflict` | both source and target exist with user content |
| `skip` | source missing, `PROTECTED_PATHS`, or `rename-dir` with target absent failing `dirHasManifestEntries(item.from, hashes)` (even under `--force`, protects unowned dirs sharing retired Trellis names) |

`sortMigrationsForExecution`: deeper `rename-dir` → other `rename-dir` → `rename`/`delete`.

**Breaking-change hard-fail** (prevents silent half-migration):

```text
if pendingMigrationCount > 0 && !options.migrate && !options.dryRun
   && cliVsProject > 0 && projectVersion !== "unknown"
   && metadata.breaking && metadata.recommendMigrate
  → process.exit(1)
```

(`pendingMigrationCount` excludes `safe-file-delete`.) When the gate applies AND `--migrate` is passed, `breakingBypass = true` ignores `update.skip` in both `collectTemplateFiles` and `collectSafeFileDeletes` (`allowed_hashes` still protects user-customized files).

---

## Apply Phase Order

1. **Backup** (`createFullBackup`): snapshots `ALL_MANAGED_DIRS` + `AGENTS.md` into `.trellis/.backup-<ISO-ts>/`. `shouldExcludeFromBackup` excludes previous backups, `node_modules/`, user-data dirs (`workspace/`, `tasks/`, `spec/`, `backlog/`, `agent-traces/`), and worktree dirs (`/worktrees/`, `/worktree/`). `collectAllFiles` never follows symlinks or Windows junctions.
2. **Migrations** (`--migrate` only): `auto` items (depth-sorted), then `confirm` items (default interactive action `backup-rename` leaves `<new>.backup`). Updates hashes (`renameHash`/`removeHash`). `cleanupEmptyDirs` gated by `isManagedPath` + `isManagedRootDir`. Runs `renameTracesToJournal` last (skips existing targets with warning).
3. **`safe-file-delete`** (`executeSafeFileDeletes`): deletes hash-matched, unprotected, non-skipped (unless bypassed) retired files whose path is not in current templates; prunes empty parents.
4. **New writes**: `mkdir -p` + `writeFileSync`; `chmod 755` for `.sh`/`.py`.
5. **Auto-update writes**: same as step 4.
6. **Conflict resolution**: prompts via `promptConflictResolution` with `applyToAll` (`[a]`/`[s]`/`[n]`) → `overwrite` / `skip` / `create-new` (`<path>.new`).
7. **`configSectionsAdded`** (real upgrades only: `cliVsProject > 0 && projectVersion !== "unknown"`): `applyConfigSectionsAdded` dedupes by `file::sentinel`, skips present sentinels (idempotent), appends via `extractConfigSection` without clobbering user `config.yaml` edits.
8. **Version stamp**: `updateVersionFile` writes `cliVersion` to `.trellis/.version`.
9. **Hash refresh**: `updateHashes` for `newFiles`, `autoUpdateFiles`, overwritten `changedFiles`, and `missingAgentsMdHash` (NOT `.new` or skipped files).
10. **Migration task creation**: when crossing `breaking: true` with non-empty `migrationGuide`, creates `.trellis/tasks/<MM-DD>-migrate-to-<cliVersion>/` (`task.json` via `emptyTaskJson` + `prd.md`); skips if exists. Reads assignee via strict `name=<value>` regex (never raw `.trim()`).
11. **Banners**: breaking-change banner and `--migrate` hint printed last.

## Shadowed Legacy Skill Cleanup

`commands/update-legacy-skills.ts:collectShadowedLegacySkills` removes unmodified `trellis-*` directories under `.agent/skills/` (Antigravity, incl. legacy `trellis-spec-bootstarp`) and `.pi/skills/` (Pi) whenever templates manage `.agents/skills/trellis-*`. Never follows symlinks; skips `update.skip` paths and directories containing modified tracked files or untracked user files.
