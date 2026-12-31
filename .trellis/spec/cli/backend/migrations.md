# Migration System

Manifest-driven migration system for template renames, deletions, and additive config updates.

- Logic: `packages/cli/src/migrations/index.ts` (dynamically loads JSON; auto-copied to `dist`)
- Manifests: `packages/cli/src/migrations/manifests/{version}.json`
- Types/integration: `packages/cli/src/types/migration.ts`, `packages/cli/src/utils/template-hash.ts`, `packages/cli/src/commands/update.ts`

## Manifest Schema & Breaking-Release Rule

Fields: `version`, `description`, `breaking`, `recommendMigrate`, `changelog`, `migrations[]`, optional `configSectionsAdded[]`, and `migrationGuide` / `aiInstructions`.

**Breaking invariant:** any manifest with `breaking: true` and `recommendMigrate: true` **MUST** include both:
- `migrationGuide` — user-facing narrative concatenated into `.trellis/tasks/MM-DD-migrate-to-<version>/prd.md` across all manifests between `fromVersion` and `toVersion`.
- `aiInstructions` — AI migration checklist (what to grep, check, and watch out for), kept separate from `migrationGuide`.

Enforced by `packages/cli/scripts/create-manifest.js` (`--stdin` exits 1 if missing). Omitting `migrationGuide` causes migration PRDs to either miss the breaking release or skip generating the migration task entirely. Non-breaking releases do not require these fields.

## Migration Types

| Type | Required fields | Notes |
|---|---|---|
| `rename` | `from`, `to` | Rename file |
| `rename-dir` | `from`, `to` | Moves whole directory (incl. user files), batch-updates hashes, removes empty source dir, processes nested dirs deepest-first |
| `delete` | `from` | Delete file (via `--migrate`) |
| `safe-file-delete` | `from`, `allowed_hashes` | Version-independent; runs on every `trellis update` without `--migrate`; deletes only if SHA256 matches `allowed_hashes` |

**`rename-dir` ownership gate:** when `to` does not exist, `rename-dir` classifies as `auto` only if the manifest records files under `from` (proving Trellis created it); otherwise it classifies as `skip` even with `--force` (avoids moving user-owned directories like `.windsurf/`). See [Filesystem Safety](./filesystem-safety.md).

**`safe-file-delete` classification:** `delete` (exists, hash matches, not protected, not in `update.skip`), `skip-missing`, `skip-modified` (hash mismatch → keep), `skip-protected`, `skip-update-skip`.

**General classification:** `auto` (unmodified / owned `rename-dir` with absent target / target holds only unmodified templates), `confirm` (user-modified; `-f` forces, `-s` skips), `conflict` (both exist and target modified → skip + manual fix), `skip` (missing source / protected / unowned `rename-dir`).

## `configSectionsAdded` (Additive `config.yaml` Sections)

Optional manifest array declaring new top-level sections in `.trellis/config.yaml`. After writing files, `trellis update` scans `getConfigSectionsAddedBetween(fromVersion, toVersion)` and appends each section whose `sentinel` substring (live or commented) is absent from the target file:

- `file`: repo-relative target path (typically `.trellis/config.yaml`)
- `sentinel`: idempotent substring gate (e.g. `"codex:"`)
- `sectionHeading`: `# <heading>` line inside a `#---` delimiter block in `packages/cli/src/templates/trellis/config.yaml` (extracted through the next `#---` or EOF)

Avoids forcing users to choose between overwriting custom config (`y`) and missing new sections (`n`).

## Protected Paths & `update.skip`

Never modified or deleted by migrations: `.trellis/workspace`, `.trellis/tasks`, `.trellis/spec`, `.trellis/.developer`, `.trellis/.current-task`. Migrating *to* a protected path is allowed (not *from*).

`update.skip` in `config.yaml` accepts file paths and directory prefixes ending in `/`; skipped paths are excluded from both template updates and `safe-file-delete`.

## Manifest Ownership Contract (CRITICAL)

`.trellis/.template-hashes.json` is the single source of truth for `trellis uninstall`. It MUST contain **only files Trellis actually wrote** — never files merely sitting in a managed directory (e.g. `.codex/sessions/*.jsonl`, `.codex/history`, `.claude/projects/*.jsonl`, user-added skills/agents, or pre-existing `AGENTS.md`).

- **`initializeHashes(cwd, { trackedPaths?, merge? })`** must derive entries from `opts.trackedPaths`, produced by `startRecordingWrites()` / `stopRecordingWrites()` in `utils/file-writer.ts`. Never walk platform dirs with `fs.readdirSync`.
- `writeFile()` calls `recordWrite(absPath)` only when creating a new file or overwriting changed content — **not** on byte-identical content, `skip-existing` skips, or `appendFile`. Configurators wanting tracking must use `writeFile()` (not direct `fs.writeFileSync`).
- **Merge mode (`merge: true`, used by `handleReinit` when adding a platform):** fresh init walks `.trellis/` with `collectFiles` + `EXCLUDE_FROM_HASH`; merge mode hashes **only** recorded `.trellis/` writes with the same exclusions, leaving untouched customized baselines and intentionally absent workflow entries intact (no silent rebase). If no workflow paths were written, do not scan `.trellis/`.

### Self-Heal: `pruneOrphanManifestKeys`

Runs before plan classification in both `trellis update` and `trellis uninstall` (`options.persist: false` on dry-run). Keeps a key iff:
1. Starts with `.trellis/` (walk-managed);
2. Appears in `PLATFORM_FUNCTIONS[id].collectTemplates()` for any configured platform;
3. Appears in `from` or `to` of any manifest in `migrations/manifests/*.json` (preserves hashes needed by rename/delete migrations);
4. Is `AGENTS.md` and either contains `TRELLIS_BLOCK_START` + `TRELLIS_BLOCK_END` or is missing on disk.

### Homedir Guard

`trellis init` and `trellis uninstall` refuse to run when `process.cwd()` equals the user's home directory via `isCwdHomedir()` (`utils/cwd-guard.ts`: `fs.realpathSync.native()`, Windows lowercasing, permissive on lookup error). Override with `TRELLIS_ALLOW_HOMEDIR=1` only (`--force` does not bypass).

## `workflow.md` Whole-File Update Contract

`.trellis/workflow.md` is runtime input (`get_context.py`, `workflow_phase.py`, SessionStart strippers, per-turn hooks), not just docs. `trellis update` must keep it on the whole-file template path (match hash → update whole file; user-edited → `confirm`/`--force`/`--skip`). Do **not** partial-merge only `[workflow-state:*]` blocks — platform markers outside those blocks (e.g. `[codex-inline]` / `[codex-sub-agent]`) would go stale and break `--mode phase --platform codex`.

## Required Tests & CLI Usage

- Integration: pre-populated user files under `.codex/`, `.claude/`, `.opencode/` survive init+uninstall; pre-existing `AGENTS.md` survives; poisoned manifest key pruned by update/uninstall; adding a second platform keeps custom `.trellis/` files marked modified (`isTemplateModified`); versioned upgrade tests verify `.version` advance and updated `workflow.md` runtime markers.
- Unit: `recordWrite` (new/overwrite recorded; identical/skip/append ignored), `pruneOrphanManifestKeys` (4 preserve classes; rewrites only when pruning), `isCwdHomedir` (symlinked home, subdir, Windows case-insensitivity).

```bash
trellis update              # Show migration prompt
trellis update --migrate    # Run migrations (prompt on modified files)
trellis update --migrate -f # Force (with backup)
trellis update --migrate -s # Skip modified files
```
