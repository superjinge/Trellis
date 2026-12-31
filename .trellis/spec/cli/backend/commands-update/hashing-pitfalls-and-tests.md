# `trellis update` — Hashing, Boundaries, Common Pitfalls & Tests

## Hashing & Idempotency

`.trellis/.template-hashes.json` is the contract that makes `analyzeChanges` work. Schema and helpers live in `utils/template-hash.ts`. Update interacts with it via:

- `loadHashes(cwd)` at the top of `update()`
- `computeHash(content)` for inline checks (`isKnownUntrackedTemplate`, `safe-file-delete` matching)
- `isTemplateModified(cwd, path, hashes)` in `classifyMigrations`
- `renameHash` / `removeHash` during migrations
- `updateHashes(cwd, files)` at the end

`saveHashes` (called by `updateHashes`/`renameHash`/`removeHash`) writes `.trellis/.template-hashes.json` via `writeFileAtomic` (temp file in the same dir + rename), not a direct `writeFileSync`. A crash mid-write can no longer truncate the manifest to `{}`, which would otherwise make every managed file look user-modified on the next run. See [Filesystem Safety § 1](../filesystem-safety.md).

`migrations.md` documents the relationship to `allowed_hashes` in `safe-file-delete` migrations: the hash file tracks "Trellis-installed bytes" (so update can detect user edits); `allowed_hashes` is a bounded set of "known-pristine bytes" the manifest blesses for auto-deletion. They are different sets — a user file might have a recorded hash but not be `allowed_hashes`-eligible.

The idempotency invariant ("re-running update on a clean repo writes nothing") rests on three pieces of hygiene:

1. **`collectTemplateFiles` resolves all placeholders the same way init does.** The most common bug is forgetting to pipe a new placeholder through `configurators/shared.ts:replacePythonCommandLiterals` (or the per-platform `resolvePlaceholders`) inside a configurator's `collectTemplates` lambda. Init writes resolved bytes; update collects unresolved templates; hashes mismatch every run. See `platform-integration.md > Common Mistakes > "Template placeholder not resolved in collectTemplates"`.
2. **Init and update agree on what files exist.** Anything `collectTemplateFiles` lists must also be created by `init`, otherwise update auto-adds it on every run. See `platform-integration.md > Common Mistakes > "Template listed in update but not created by init"`.
3. **The runtime templates are byte-stable.** `workflowMdTemplate` and `buildAgentsMdTemplate` should return the same content when given the same inputs across runs. The CLI tests this via `update.integration.test.ts > #1 same version update is a true no-op` (full snapshot before/after).

---

## Boundaries with `init`

Update and init share the same template producers:

| Helper | Producer |
|---|---|
| Collect platform files | `configurators/index.ts:collectPlatformTemplates` (init does it via `configurePlatform` writing them out; update gathers them via the parallel `collectTemplates` lambda in `PLATFORM_FUNCTIONS`) |
| Detect platforms | `configurators/index.ts:getConfiguredPlatforms` |
| Backup roots | `configurators/index.ts:ALL_MANAGED_DIRS` (also the source of `BACKUP_DIRS` in update) |
| Empty-dir cleanup gate | `configurators/index.ts:isManagedPath` / `isManagedRootDir` |
| Python script bundle | `templates/trellis/index.ts:getAllScripts` |
| Init hash seeding | `utils/template-hash.ts:initializeHashes` (init); update keeps it fresh via `updateHashes` |

What's unique to update:

- Whole-file hash-gated update for bundled native `workflow.md`; non-native workflows are user-managed by removing the workflow hash entry.
- Managed-block merge for `AGENTS.md` (init writes the bundled template directly).
- Snapshot backup at `.trellis/.backup-<timestamp>/`.
- Migration plan + execution.
- `configSectionsAdded` append path.
- npm-version advisory check (init has no remote check today).
- Migration task generation.

Init has no notion of "what was here before" — it always assumes a fresh slate and is gated by `--force` / `--skip-existing`. Update is the only command that reasons about prior state via hashes.

---

## Boundaries with `migrations.md`

`migrations.md` is the canonical reference for: manifest schema (all fields including `breaking` / `recommendMigrate` / `migrationGuide` / `aiInstructions` / `configSectionsAdded`), migration types (`rename` / `rename-dir` / `delete` / `safe-file-delete`), classification rules per type, hash relationships (`allowed_hashes` vs `.template-hashes.json`), `update.skip` config, protected paths, and walk-table helpers (`getMigrationsForVersion` / `getAllMigrations` / `getMigrationMetadata` / `getConfigSectionsAddedBetween`).

This document does NOT restate any of that. When extending update behavior, decide which side of the line your change lives on:

- New manifest field → `migrations.md`, plus the consumer wiring in `update.ts`.
- New CLI flag, new interactive prompt, new write phase, new banner → here.
- New migration *type* → both: define the type and classification in `migrations.md`, define the executor in `update.ts:executeMigrations`.

---

## Common Pitfalls

### Multi-version hop chain (v0.4 → v0.5+)

`getMigrationsForVersion(from, to)` walks every manifest where `manifest.version` falls strictly above `from` and ≤ `to`. A v0.4 → v0.5.6 jump applies migrations from 0.4.x.y, 0.5.0.0, 0.5.1, …, 0.5.6 in version order. If any of those manifests is `breaking` + `recommendMigrate: true`, the breaking gate fires once for the whole hop. Consequence: a user who deferred upgrades for several releases sees a single hard-fail without `--migrate`, but the migration list can be very long. Test with `--dry-run` before running `--migrate` on big hops.

### Breaking + recommendMigrate must ship `migrationGuide`

`migrations.md` documents this: a manifest with `breaking: true` AND `recommendMigrate: true` MUST also define `migrationGuide` (and conventionally `aiInstructions`). The reason update.ts cares is the migration-task generator: `getMigrationMetadata` aggregates `migrationGuides` across every manifest in the hop; if the breaking manifest is missing one, the user gets either (a) a task PRD full of older guides with no mention of the actual breaking release, or (b) no task at all if every guide in the range is missing. Historical incident: 0.5.0-beta.0 shipped without a `migrationGuide` and was hotfixed in 0.5.0-beta.9. The `packages/cli/scripts/create-manifest.js` `--stdin` mode now hard-fails on this combination at manifest authoring time.

### Orphan migrations

If `.trellis/.version` says you're already on the latest CLI but a stale `from` path still exists on disk and the new `to` doesn't, that's an orphan. `update()` always scans `getAllMigrations()` for orphans regardless of version range and adds them to `pendingMigrations`. They show up under "⚠️ Detected incomplete migrations from previous updates" in the printed plan. Causes: a previous run was interrupted between `migrations` execution and `updateVersionFile`; a previous run skipped the migration via `[s]` and the user expected it to apply later; manifest authoring error (a v0.4 entry referencing a path that was already moved before v0.4 ever shipped). All three resolve the same way: `trellis update --migrate`.

### Backup bloat

Every non-trivial run creates `.trellis/.backup-<timestamp>/`. `BACKUP_EXCLUDE_PATTERNS` keeps user-data trees and platform worktrees out, but the snapshot still includes every managed config file in every platform directory. Power users with 8+ platforms configured can accumulate hundreds of MB of backups over a few months. There is no automatic pruning today — Trellis treats backups as user data ("cleanup is your call"). If you add automatic pruning, it must be opt-in and must not delete backups newer than the last successful version transition (otherwise a debug rollback path disappears).

### `node_modules/` under managed dirs

OpenCode's plugin pattern installs npm dependencies under `.opencode/`. Without `/node_modules/` in `BACKUP_EXCLUDE_PATTERNS`, every backup would snapshot the entire dependency tree (`update.integration.test.ts > #27 backup skips managed node_modules dependency trees` regression-tests this). When adding a new platform that ships dependencies, verify the pattern still catches them; if the platform uses a non-standard path, extend `BACKUP_EXCLUDE_PATTERNS`.

### `.developer` raw-trim foot-gun

`init_developer.py` writes `.trellis/.developer` as `key=value` lines:

```text
name=<developer-name>
initialized_at=<iso8601>
```

Reading the file with `fs.readFileSync(...).trim()` and using the result as `assignee` embeds the `name=` prefix and the `initialized_at` line into the task. The migration-task creator at the end of `commands/update.ts:update` uses the strict regex `/^\s*name\s*=\s*(.+?)\s*$/m` for exactly this reason. Don't "simplify" it.

### Idempotency churn after adding a placeholder

Symptom: every `trellis update` shows the same hooks/settings file as auto-updated. Root cause: a configurator's `configure()` resolves a placeholder before writing, but `collectTemplates` returns the unresolved template. Fix: every placeholder must be resolved in BOTH places. The cleanest pattern is to share a `resolvePlaceholders(...)` call in both code paths inside `configurators/<platform>.ts`. See `platform-integration.md > Common Mistakes > "Template placeholder not resolved in collectTemplates"`.

### "Modified by you" on a file the user never touched

Two failure modes here:

1. The file was written before hash tracking existed for that path (legacy install). Solution for AGENTS.md is `LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES`. Adding the same escape hatch for other paths is acceptable but should be a last resort — the proper fix is to backfill hashes.
2. Two writers produced byte-different content for the same path. The classic case: `.agents/skills/<skill>/SKILL.md` written by both Codex and Gemini configurators with platform-specific `{{CMD_REF:name}}` resolution. Fix: use `configurators/shared.ts:resolvePlaceholdersNeutral` for shared destinations. See `platform-integration.md > "Rule: .agents/skills/ writes use resolvePlaceholdersNeutral()"`.

### `--allow-downgrade` is a foot-gun

Migrations are forward-only. A user who downgrades while staying on the same major usually gets away with it (templates revert, user files preserved), but anything that depends on a migration applied since the target version (e.g., a renamed directory, a deleted legacy file restored under its new name) will be broken. `--allow-downgrade` is genuinely an escape hatch, not a supported workflow.

### Codex two-layer upgrade

Old Trellis used `.agents/skills/` as the Codex configDir; current Trellis uses `.codex/` plus a shared `.agents/skills/` layer. `commands/update.ts:needsCodexUpgrade` detects the legacy state by looking for command-as-skill marker entries (`trellis-continue/SKILL.md`, `trellis-finish-work/SKILL.md`) in the hash file, then excludes any configured non-Codex platform whose current template collector declares those same marker paths. Current non-Codex platforms with a private command surface, such as ZCode, must not declare those marker paths under `.agents/skills`; this keeps combined installs from producing hash churn and keeps the Codex legacy detector unambiguous. When legacy Codex is detected, `update()` injects `codex` into `extraPlatforms` so `collectTemplateFiles` produces the missing `.codex/` files.

General platform detection also uses template hashes, but with a stricter
ownership intersection: a platform counts only when the manifest contains a
path declared by that platform's current `collectTemplates()` output and the
path is under its private `configDir`. Shared `.agents/skills/` entries cannot
activate Codex, Gemini, Pi, or Kimi, and native platform directories cannot
activate themselves. Keep both filters; dropping either one can create bogus
platform detections and unsafe update/uninstall plans.

### Things that look like bugs but aren't

- The `Proceed?` prompt asks for confirmation even when the only "change" is a version bump. Some of those cases short-circuit before the prompt (no file changes, no migrations, no safe-deletes — see the early return after `analyzeChanges`); others legitimately have changes worth confirming.
- `getLatestNpmVersion` failure ("unable to fetch") is silent on the npm side and prints a single grayed-out line. The proxy setup happens in `commands/update.ts:update` via `utils/proxy.ts:setupProxy`; users behind a corporate proxy without `HTTP_PROXY` / `HTTPS_PROXY` set will see the gray line forever. This is intentional — the npm check is advisory only.

---

## Test Conventions

Integration tests live in `test/commands/update.integration.test.ts` (numbered cases `#1 .. #27` plus named cases like `workflow-md-r4`). The fixture pattern:

```typescript
beforeEach: mkdtemp + cwd-spy + console-mute + fetch-stub
setupProject(): await init({ yes: true, force: true })
test body:
  1. mutate the temp project to simulate the scenario (delete a file, edit a file, swap hashes, edit config.yaml, ...)
  2. call await update({ ...flags })
  3. assert on filesystem state and (optionally) on inquirer mock state
afterEach: restoreAllMocks + rm -rf tmp
```

External mocks: `figlet` (banner), `inquirer` (prompts; usually default `{ proceed: true }` and per-test overrides for migration-action and conflict-resolution prompts), `node:child_process.execSync` (Python detection), `globalThis.fetch` (npm registry). No filesystem or VERSION mocks — tests rely on the real CLI version and real bundled templates.

Hash file helpers `readHashesV2` / `writeHashesV2` (defined in the test file) bypass `utils/template-hash.ts` to inject precise hash states. Use them when the test's behavior depends on a specific tracked-vs-modified condition that's awkward to construct via `init` + edit.

Internal helpers exported with `@internal Exported for testing only` JSDoc tags:

- `loadUpdateSkipPaths`
- `extractConfigSection`
- `applyConfigSectionsAdded`
- `shouldExcludeFromBackup`
- `cleanupEmptyDirs`
- `sortMigrationsForExecution`

These are unit-tested in `test/commands/update-internals.test.ts`. Don't widen the public surface of `commands/update.ts` for testing — keep additions to those `@internal` exports.

What you should test when extending update:

| Change | Required test |
|---|---|
| New `UpdateOptions` flag | A new `#NN` integration case exercising the flag |
| New write phase | A snapshot-style test (full repo before/after) and a hash-tracking assertion |
| New idempotency-affecting helper | A "re-run produces no changes" test (model: `#1 same version update is a true no-op`) |
| New protected-path or backup-exclude pattern | A `shouldExcludeFromBackup` unit test in `update-internals.test.ts` |
| New migration type | Add classification + execution unit tests, then a multi-step scenario in the integration suite |
| Block-merge change to `workflow.md` / `AGENTS.md` | At least one test asserting both "user prose preserved" and "managed block updated" |

When a test reaches into `getAllMigrations()` or `getMigrationsForVersion`, it's exercising the boundary with `migrations/index.ts` — keep those assertions narrow (e.g., "this manifest's safe-file-delete fires") so they don't break every time the manifest list grows.
