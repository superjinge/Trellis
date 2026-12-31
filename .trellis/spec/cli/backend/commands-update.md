# `trellis update` Command

How `trellis update` upgrades a user project's bundled Trellis assets (Python scripts, workflow.md, AGENTS.md, platform configs) from the version recorded in `.trellis/.version` to the version of the installed CLI.

This spec covers the command pipeline, flags, interactive surface, and the subsystems update orchestrates. Manifest mechanics — schema fields, migration types, hash gating semantics — live in `migrations.md`. This document references that one rather than restating it.

---

## Overview

User-facing contract:

- Input: a project directory containing `.trellis/`, the CLI binary on `PATH`.
- Output: bundled templates on disk match the CLI version; `.trellis/.version` advanced; modified files preserved or backed up; renamed/deleted files migrated when `--migrate`; legacy deprecated files cleaned up via hash-verified `safe-file-delete`; a follow-up migration task created when the upgrade crosses a breaking release with a `migrationGuide`.
- Side effects: snapshot backup at `.trellis/.backup-<timestamp>/`, `.trellis/.template-hashes.json` rewritten, optional `.trellis/tasks/<MM-DD>-migrate-to-<version>/` task tree.

Two big invariants:

1. **Idempotent**: re-running `trellis update` immediately after a successful run prints `✓ Already up to date!` and writes nothing. If you ever see auto-update churn on a clean re-run, the cause is almost always a placeholder unresolved in `collectTemplateFiles` (see Common Pitfalls).
2. **User edits are never silently overwritten**. Anything outside Trellis-managed templates is in `PROTECTED_PATHS`; anything inside whose hash differs from the recorded one drops to the conflict prompt or `--force` / `--skip-all` / `--create-new` policy.

---

## Command Entry

Wired in `cli/index.ts` via Commander:

```text
trellis update
  [--dry-run]            preview only
  [-f, --force]          overwrite all changed files; also bypasses final "Proceed?" confirm and forces modified migrations
  [-s, --skip-all]       skip all changed files; also auto-skips modified migrations under --migrate
  [-n, --create-new]     write `.new` copies for changed files
  [--allow-downgrade]    permit CLI < project version
  [--migrate]            apply pending file migrations (renames/deletes)
```

The action handler in `cli/index.ts` constructs `UpdateOptions` and calls `commands/update.ts:update`. There is no env override surface today — flags are the only knobs. (Note: `setupProxy()` in `commands/update.ts:update` reads `HTTP_PROXY` / `HTTPS_PROXY` for the npm version check, but that's the only env input.)

`UpdateOptions` is the public interface:

```typescript
interface UpdateOptions {
  dryRun?: boolean;
  force?: boolean;
  skipAll?: boolean;
  createNew?: boolean;
  allowDowngrade?: boolean;
  migrate?: boolean;
}
```

Note that `force` / `skipAll` / `createNew` are mutually exclusive in spirit but the code does not assert mutual exclusivity. They are checked in priority order in `commands/update.ts:promptConflictResolution`. `force` also doubles as "non-interactive" — it skips the global `Proceed?` confirm in `commands/update.ts:update`.

---

## Module Structure

`commands/update.ts` is a thin orchestrator and re-export facade preserving 100% of public and `@internal` exports. Implementation lives in 6 strictly acyclic sub-modules under `commands/update/`, alongside 3 unchanged sibling helpers (`update-backup.ts`, `update-diff.ts`, `update-legacy-skills.ts`):

| Module | Responsibility |
|---|---|
| `update/types.ts` | Shared types (`UpdateOptions`, `FileChange`, `ChangeAnalysis`, `ConflictAction`, `SafeFileDeleteClassified`, `TemplateWriteResult`, `AggregatedMigrationMetadata`) |
| `update/config-and-managed.ts` | Managed-block merging (`AGENTS.md`, Copilot instructions), `PROTECTED_PATHS`, `update.skip` parsing, additive `config.yaml` section extraction/append, scalar/registry/`statusLine` preservation |
| `update/snapshot-backup.ts` | Full managed-dir snapshot backups, backup exclusions, `.version` read/write, npm latest check, symlink-safe recursive file scan |
| `update/template-collector.ts` | `needsCodexUpgrade`, registry & platform template collection, symlink alias deduplication & stale hash pruning, `analyzeChanges`, `collectUnchangedFileHashRepairs`, summary printing |
| `update/migrations-runner.ts` | `safe-file-delete` classification/execution, orphaned migration detection, `dirHasManifestEntries` ownership gate, `classifyMigrations`, depth-sorted `executeMigrations`, `renameTracesToJournal` |
| `update/apply-and-reporting.ts` | Interactive conflict resolution, template write loop, `commitUpdatedHashes`, `createMigrationTaskIfNeeded` (strict `.developer` regex), version header, breaking-change gates/banners, final summary |

---

## Split Topic Specs

- [Update Plan Composition, Flags, Migration Triggers, Apply & Legacy Skill Cleanup](./commands-update/plan-flags-and-apply.md)
- [Hashing & Idempotency, Boundaries, Common Pitfalls & Test Conventions](./commands-update/hashing-pitfalls-and-tests.md)
