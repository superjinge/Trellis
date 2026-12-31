# `trellis update` — Hashing, Boundaries, Common Pitfalls & Tests

## Hashing & Idempotency

`.trellis/.template-hashes.json` tracks "Trellis-installed bytes" via `utils/template-hash.ts` (`loadHashes`, `loadHashesChecked`, `commitHashManifestChanges`, `computeHash`, `isTemplateModified`, `renameHash`, `removeHash`, `updateHashes`). `saveHashes` writes v2 `{ __version: 2, hashes, userDeleted? }` through `writeFileAtomic` (`userDeleted` omitted when empty).

- **Manifest mutation invariant**: every writer (`updateHashes`, `updateHashFromFile`, `removeHash`, `renameHash`, `initializeHashes(merge: true)`, `pruneOrphanManifestKeys`, `executeShadowedLegacySkillDeletes`, `migrations-runner.ts`, `commitUpdatedHashes`) MUST load via `loadHashesChecked()` (refusing `corrupt` or `unsupported_version` without silently wiping), preserve `userDeleted`, and remove re-hashed/renamed-into keys from `userDeleted` so `hashes` and `userDeleted` stay disjoint.
- **Update ordering invariant**: `update.ts` aborts with exit code 1 on `corrupt`/`unsupported_version` manifests, commits hashes (and prunes `userDeletedFiles` from `hashes` into `userDeleted`) strictly **before** calling atomic `updateVersionFile()`, and uses millisecond + collision-suffix `.backup-YYYY-MM-DDTHH-MM-SS-mmm[-N]` dirs.
- `loadHashes()` stays backwards-compatible (returns `{}` on missing/legacy/corrupt/unsupported); `update.ts` and `ablate.ts` use `loadHashesChecked()`.

- `allowed_hashes` (in `safe-file-delete` manifests) is a separate set of "known-pristine bytes" blessed for auto-deletion — having a recorded hash does not imply `allowed_hashes` eligibility.
- Idempotency ("re-run on clean repo writes nothing") requires:
  1. `collectTemplateFiles` resolves every placeholder identically to `init` (including `replacePythonCommandLiterals` / `resolvePlaceholders`).
  2. Every file emitted by `collectTemplateFiles` is also created by `init`.
  3. Runtime templates (`workflowMdTemplate`, `buildAgentsMdTemplate`) are byte-stable for identical inputs.

---

## Boundaries

- **Shared with `init`**: `collectPlatformTemplates`, `getConfiguredPlatforms`, `ALL_MANAGED_DIRS` (`BACKUP_DIRS`), `isManagedPath`/`isManagedRootDir`, `getAllScripts`, `template-hash.ts`.
- **Unique to `update`**: whole-file hash-gated native `workflow.md`, `AGENTS.md` managed-block merge, `.trellis/.backup-<ts>/` snapshot, migration plan/execution, `configSectionsAdded`, advisory npm check, migration task creation.
- **`migrations.md` owns**: manifest schema, migration types/classification, `allowed_hashes`, `update.skip`, `PROTECTED_PATHS`, and walk helpers. Put new manifest fields there; new flags/prompts/write phases/banners in `plan-flags-and-apply.md`; new migration types in both.

---

## Common Pitfalls

- **Multi-version hop chain**: `getMigrationsForVersion(from, to)` applies every manifest in `(from, to]` in order; any `breaking` + `recommendMigrate: true` manifest triggers the gate once for the whole hop.
- **Breaking + `recommendMigrate` without `migrationGuide`**: starves migration-task PRDs (caught at authoring time by `packages/cli/scripts/create-manifest.js --stdin`).
- **Orphan migrations**: `update()` always scans `getAllMigrations()` for stale `from` paths whose `to` is missing (interrupted run, skipped `[s]`, or authoring error); `trellis update --migrate` cleans them up.
- **Backup bloat & `node_modules/`**: backups are never auto-pruned (treat as user data; any future prune must be opt-in and keep backups newer than the last version transition). Keep `/node_modules/` in `BACKUP_EXCLUDE_PATTERNS` so managed plugin trees (e.g. `.opencode/`) are not snapshotted.
- **`.developer` raw-trim foot-gun**: `.trellis/.developer` stores `name=<dev>\ninitialized_at=<iso>`. Always parse assignee with `/^\s*name\s*=\s*(.+?)\s*$/m`, never `.trim()`.
- **Idempotency churn after adding a placeholder**: resolve placeholders in both `configure()` and `collectTemplates()` via a shared helper.
- **False "modified by you"**: caused by pre-tracking legacy writes (last-resort whitelist like `LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES`) or two writers emitting different bytes to `.agents/skills/` (fix with `resolvePlaceholdersNeutral`).
- **`--allow-downgrade` foot-gun**: migrations are forward-only; downgrade is an escape hatch, not a supported workflow.
- **Codex two-layer upgrade & platform detection**: `needsCodexUpgrade` checks command-as-skill markers (`trellis-continue/SKILL.md`, `trellis-finish-work/SKILL.md`) in the hash file, excluding non-Codex platforms whose `collectTemplates()` declares those paths (private-command platforms like ZCode must NOT declare them under `.agents/skills/`). General platform detection requires BOTH: path declared by that platform's `collectTemplates()` AND path under its private `configDir` (shared `.agents/skills/` entries never activate Codex/Gemini/Pi/Kimi).
- **Expected non-bugs**: `Proceed?` prompt still fires when meaningful changes exist; advisory `getLatestNpmVersion` failure prints one gray line (uses `utils/proxy.ts:setupProxy`, silent behind unconfigured corporate proxies).

---

## Test Conventions

- **Integration**: `test/commands/update.integration.test.ts` (`mkdtemp` + `cwd` spy + `setupProject()` via `init({ yes: true, force: true })` + mutate + `update(flags)` + fs/inquirer assertions; mocks `figlet`, `inquirer`, `execSync`, `globalThis.fetch`; real CLI version & templates). Use test-local `readHashesV2`/`writeHashesV2` for precise hash states.
- **Unit**: `test/commands/update-internals.test.ts` covers `@internal` exports only (`loadUpdateSkipPaths`, `extractConfigSection`, `applyConfigSectionsAdded`, `shouldExcludeFromBackup`, `cleanupEmptyDirs`, `sortMigrationsForExecution`) — don't widen public surface for tests.

| Change | Required test |
|--------|---------------|
| New `UpdateOptions` flag | New `#NN` integration case |
| New write phase | Full before/after snapshot + hash-tracking assertion |
| Idempotency-affecting helper | Re-run no-op test |
| Protected/backup-exclude pattern | `shouldExcludeFromBackup` unit test |
| New migration type | Classification + execution unit tests + multi-step integration case |
| `workflow.md` / `AGENTS.md` merge | User prose preserved AND managed block updated |

Keep assertions against `getAllMigrations()` / `getMigrationsForVersion()` narrow so adding manifests does not break unrelated tests.
