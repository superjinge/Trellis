import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import inquirer from "inquirer";

import type {
  ClassifiedMigrations,
  MigrationAction,
  MigrationItem,
  MigrationResult,
  TemplateHashes,
} from "../../types/migration.js";
import {
  computeHash,
  isTemplateModified,
  loadHashesChecked,
  removeHash,
  renameHash,
  saveHashes,
} from "../../utils/template-hash.js";
import { toPosix } from "../../utils/posix.js";
import { cleanupEmptyDirs } from "../../utils/managed-paths.js";
import { isProtectedPath } from "./config-and-managed.js";
import { collectAllFiles } from "./snapshot-backup.js";
import type { SafeFileDeleteClassified } from "./types.js";

/**
 * Collect and classify safe-file-delete migrations
 *
 * safe-file-delete auto-executes (no --migrate needed) when:
 * - File exists
 * - Content hash matches allowed_hashes
 * - Path is not protected or in update.skip
 * - Path is not owned by the current template set
 */
export function collectSafeFileDeletes(
  migrations: MigrationItem[],
  cwd: string,
  skipPaths: string[],
  currentTemplatePaths: ReadonlySet<string>,
  /**
   * Bypass `update.skip` for safe-file-delete. Enable this for breaking releases
   * where honoring skip would leave the project half-migrated (old files at
   * protected paths sitting next to the new architecture forever). The hash
   * check in `allowed_hashes` is still the ultimate safety net — user-modified
   * files still stay put with a "skip-modified" warning.
   */
  bypassUpdateSkip = false,
): SafeFileDeleteClassified[] {
  // Historical migrations are loaded forever, so current template ownership
  // must win when a later release intentionally restores a retired path.
  const safeDeletes = migrations.filter(
    (m) => m.type === "safe-file-delete" && !currentTemplatePaths.has(m.from),
  );
  const results: SafeFileDeleteClassified[] = [];

  for (const item of safeDeletes) {
    const fullPath = path.join(cwd, item.from);

    // Check: file exists?
    if (!fs.existsSync(fullPath)) {
      results.push({ item, action: "skip-missing" });
      continue;
    }

    // Check: protected path? (user data dirs — always protected, never bypassed)
    if (isProtectedPath(item.from)) {
      results.push({ item, action: "skip-protected" });
      continue;
    }

    // Check: update.skip? (can be bypassed for breaking releases)
    if (
      !bypassUpdateSkip &&
      skipPaths.some(
        (skip) =>
          item.from === skip ||
          item.from.startsWith(skip.endsWith("/") ? skip : skip + "/"),
      )
    ) {
      results.push({ item, action: "skip-update-skip" });
      continue;
    }

    // Check: hash matches allowed_hashes?
    if (!item.allowed_hashes || item.allowed_hashes.length === 0) {
      // No allowed hashes defined — skip for safety
      results.push({ item, action: "skip-modified" });
      continue;
    }

    try {
      const content = fs.readFileSync(fullPath, "utf-8");
      const fileHash = computeHash(content);
      if (item.allowed_hashes.includes(fileHash)) {
        results.push({ item, action: "delete" });
      } else {
        results.push({ item, action: "skip-modified" });
      }
    } catch {
      results.push({ item, action: "skip-missing" });
    }
  }

  return results;
}

/**
 * Print safe-file-delete summary
 */
export function printSafeFileDeleteSummary(
  classified: SafeFileDeleteClassified[],
): void {
  const toDelete = classified.filter((c) => c.action === "delete");
  const modified = classified.filter((c) => c.action === "skip-modified");
  const updateSkip = classified.filter((c) => c.action === "skip-update-skip");

  if (
    toDelete.length === 0 &&
    modified.length === 0 &&
    updateSkip.length === 0
  ) {
    return;
  }

  console.log(chalk.cyan("  Deprecated commands cleanup:"));

  if (toDelete.length > 0) {
    for (const c of toDelete) {
      console.log(
        chalk.green(
          `    ✕ ${c.item.from}${c.item.description ? ` (${c.item.description})` : ""}`,
        ),
      );
    }
  }

  if (modified.length > 0) {
    for (const c of modified) {
      console.log(chalk.yellow(`    ? ${c.item.from} (modified, skipped)`));
    }
  }

  if (updateSkip.length > 0) {
    for (const c of updateSkip) {
      console.log(chalk.gray(`    ○ ${c.item.from} (skipped, update.skip)`));
    }
  }

  console.log("");
}

/**
 * Execute safe-file-delete items (delete files + clean up empty dirs)
 */
export function executeSafeFileDeletes(
  classified: SafeFileDeleteClassified[],
  cwd: string,
): number {
  const toDelete = classified.filter((c) => c.action === "delete");
  let deleted = 0;

  for (const c of toDelete) {
    const fullPath = path.join(cwd, c.item.from);
    try {
      fs.unlinkSync(fullPath);
      removeHash(cwd, c.item.from);
      cleanupEmptyDirs(cwd, path.dirname(c.item.from));
      deleted++;
    } catch {
      // File may have been removed between classify and execute
    }
  }

  return deleted;
}

/**
 * Detect "orphaned" migrations where source still exists and target does not,
 * even though the version stamp already moved past the migration version.
 */
export function collectOrphanedMigrations(
  allMigrations: MigrationItem[],
  pendingMigrations: MigrationItem[],
  cwd: string,
): MigrationItem[] {
  return allMigrations.filter((item) => {
    // Only check rename and rename-dir migrations
    if (item.type !== "rename" && item.type !== "rename-dir") return false;
    if (!item.from || !item.to) return false;

    const oldPath = path.join(cwd, item.from);
    const newPath = path.join(cwd, item.to);

    // Orphaned if: source exists AND target doesn't exist
    // AND this migration isn't already in pendingMigrations
    const sourceExists = fs.existsSync(oldPath);
    const targetExists = fs.existsSync(newPath);
    const alreadyPending = pendingMigrations.some(
      (m) => m.from === item.from && m.to === item.to,
    );

    return sourceExists && !targetExists && !alreadyPending;
  });
}

/**
 * Whether every file under `dirRelativePath` byte-matches the CURRENT
 * template content for its path. Stricter than {@link isDirectorySafeToReplace},
 * which also accepts files that are merely unmodified relative to an old
 * stored hash (i.e. stale-but-untouched). Used to decide the safe *direction*
 * of a rename-dir merge when both source and target exist: if the target
 * already holds canonical current-version bytes, the source (however it got
 * there) must not be allowed to overwrite it with older/differently-flavored
 * content (#447 — a legacy `.pi/skills/` copy rendered with the Pi-specific
 * resolver must not clobber the shared, neutral `.agents/skills/` content
 * Codex/Gemini already wrote).
 */
function dirMatchesCurrentTemplates(
  cwd: string,
  dirRelativePath: string,
  templates: Map<string, string>,
): boolean {
  const dirFullPath = path.join(cwd, dirRelativePath);
  if (!fs.existsSync(dirFullPath)) return false;

  const files = collectAllFiles(dirFullPath, cwd);
  if (files.length === 0) return false;

  for (const fullPath of files) {
    const relativePath = toPosix(path.relative(cwd, fullPath));
    const templateContent = templates.get(relativePath);
    if (templateContent === undefined) return false;
    if (fs.readFileSync(fullPath, "utf-8") !== templateContent) return false;
  }

  return true;
}

/**
 * Check if a directory only contains unmodified template files
 * Returns true if safe to delete:
 * - All files are tracked and unmodified, OR
 * - All files match current template content (even if not tracked)
 */
function isDirectorySafeToReplace(
  cwd: string,
  dirRelativePath: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
): boolean {
  const dirFullPath = path.join(cwd, dirRelativePath);
  if (!fs.existsSync(dirFullPath)) return true;

  const files = collectAllFiles(dirFullPath, cwd);
  if (files.length === 0) return true; // Empty directory is safe

  for (const fullPath of files) {
    // POSIX-normalize: hashes/templates keys are persisted as POSIX, but
    // `path.relative` returns OS-native separators (backslash on Windows).
    const relativePath = toPosix(path.relative(cwd, fullPath));
    const storedHash = hashes[relativePath];
    const templateContent = templates.get(relativePath);

    // Check if file matches template content (handles untracked files)
    if (templateContent) {
      const currentContent = fs.readFileSync(fullPath, "utf-8");
      if (currentContent === templateContent) {
        // File matches template - safe
        continue;
      }
    }

    // Check if file is tracked and unmodified
    if (storedHash && !isTemplateModified(cwd, relativePath, hashes)) {
      // Tracked and unmodified - safe
      continue;
    }

    // File is either user-created or user-modified - not safe
    return false;
  }

  return true;
}

/**
 * Recursively delete a directory
 */
function removeDirectoryRecursive(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  fs.rmSync(dirPath, { recursive: true, force: true });
}

/**
 * Check if a file is safe to overwrite (matches template content)
 */
function isFileSafeToReplace(
  cwd: string,
  relativePath: string,
  templates: Map<string, string>,
): boolean {
  const fullPath = path.join(cwd, relativePath);
  if (!fs.existsSync(fullPath)) return true;

  const templateContent = templates.get(relativePath);
  if (!templateContent) return false; // Not a template file

  const currentContent = fs.readFileSync(fullPath, "utf-8");
  return currentContent === templateContent;
}

/**
 * Whether the manifest records any file under `dirRelativePath` — i.e. whether
 * Trellis actually created this directory. Used to gate rename-dir migrations:
 * a directory Trellis never wrote (e.g. a user's own `.windsurf/` editor
 * config that merely shares a path with a retired Trellis platform dir) must
 * not be auto-moved.
 */
export function dirHasManifestEntries(
  dirRelativePath: string,
  hashes: TemplateHashes,
): boolean {
  const prefix = dirRelativePath.endsWith("/")
    ? dirRelativePath
    : dirRelativePath + "/";
  return Object.keys(hashes).some(
    (key) => key === dirRelativePath || key.startsWith(prefix),
  );
}

/**
 * Classify migrations based on file state and user modifications
 */
export function classifyMigrations(
  migrations: MigrationItem[],
  cwd: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
): ClassifiedMigrations {
  const result: ClassifiedMigrations = {
    auto: [],
    confirm: [],
    conflict: [],
    skip: [],
  };

  for (const item of migrations) {
    // safe-file-delete handled separately (not via --migrate)
    if (item.type === "safe-file-delete") continue;

    // Enforce PROTECTED_PATHS — never migrate FROM protected paths (prevents moving/deleting user data)
    if (isProtectedPath(item.from)) {
      result.skip.push(item);
      continue;
    }
    // For non-rename types, also block writing TO protected paths
    // rename/rename-dir are allowed to target protected paths (e.g., 0.2.0 renames into .trellis/workspace)
    if (
      item.to &&
      isProtectedPath(item.to) &&
      item.type !== "rename" &&
      item.type !== "rename-dir"
    ) {
      result.skip.push(item);
      continue;
    }

    const oldPath = path.join(cwd, item.from);
    const oldExists = fs.existsSync(oldPath);

    if (!oldExists) {
      // Old file doesn't exist, nothing to migrate
      result.skip.push(item);
      continue;
    }

    if (item.type === "rename" && item.to) {
      const newPath = path.join(cwd, item.to);
      const newExists = fs.existsSync(newPath);

      if (newExists) {
        // Both exist - check if new file matches template (safe to overwrite)
        if (isFileSafeToReplace(cwd, item.to, templates)) {
          // New file is just template content - safe to delete and rename
          result.auto.push(item);
        } else {
          // New file has user content - conflict
          result.conflict.push(item);
        }
      } else if (isTemplateModified(cwd, item.from, hashes)) {
        // User has modified the file - needs confirmation
        result.confirm.push(item);
      } else {
        // Unmodified template - safe to auto-migrate
        result.auto.push(item);
      }
    } else if (item.type === "rename-dir" && item.to) {
      const newPath = path.join(cwd, item.to);
      const newExists = fs.existsSync(newPath);

      if (newExists) {
        // Target exists - check if it only contains unmodified template files
        if (isDirectorySafeToReplace(cwd, item.to, hashes, templates)) {
          // Safe to delete target and rename source
          result.auto.push(item);
        } else {
          // Target has user modifications - conflict
          result.conflict.push(item);
        }
      } else if (dirHasManifestEntries(item.from, hashes)) {
        // Trellis created this directory (the manifest tracks files under it),
        // so the rename is ours to make.
        result.auto.push(item);
      } else {
        // Target absent and the source has no manifest record: this is very
        // likely a user-owned directory that merely shares a path with a
        // retired Trellis platform dir (e.g. a real `.windsurf/` editor
        // config). Skipping avoids silently moving the user's data out from
        // under their editor — even under --force, since skip never executes.
        result.skip.push(item);
      }
    } else if (item.type === "delete") {
      if (isTemplateModified(cwd, item.from, hashes)) {
        // User has modified - needs confirmation before delete
        result.confirm.push(item);
      } else {
        // Unmodified - safe to auto-delete
        result.auto.push(item);
      }
    }
  }

  return result;
}

/**
 * Print migration summary
 */
export function printMigrationSummary(classified: ClassifiedMigrations): void {
  const total =
    classified.auto.length +
    classified.confirm.length +
    classified.conflict.length +
    classified.skip.length;

  if (total === 0) {
    console.log(chalk.gray("  No migrations to apply.\n"));
    return;
  }

  if (classified.auto.length > 0) {
    console.log(chalk.green("  ✓ Auto-migrate (unmodified):"));
    for (const item of classified.auto) {
      if (item.type === "rename") {
        console.log(chalk.green(`    ${item.from} → ${item.to}`));
      } else if (item.type === "rename-dir") {
        console.log(chalk.green(`    [dir] ${item.from}/ → ${item.to}/`));
      } else {
        console.log(chalk.green(`    ✕ ${item.from}`));
      }
    }
    console.log("");
  }

  if (classified.confirm.length > 0) {
    console.log(chalk.yellow("  ⚠ Requires confirmation (modified by user):"));
    for (const item of classified.confirm) {
      if (item.type === "rename") {
        console.log(chalk.yellow(`    ${item.from} → ${item.to}`));
      } else {
        console.log(chalk.yellow(`    ✕ ${item.from}`));
      }
    }
    console.log("");
  }

  if (classified.conflict.length > 0) {
    console.log(chalk.red("  ⊘ Conflict (both old and new exist):"));
    for (const item of classified.conflict) {
      if (item.type === "rename-dir") {
        console.log(chalk.red(`    [dir] ${item.from}/ ↔ ${item.to}/`));
      } else {
        console.log(chalk.red(`    ${item.from} ↔ ${item.to}`));
      }
    }
    console.log(
      chalk.gray(
        "    → Resolve manually: merge or delete one, then re-run update",
      ),
    );
    console.log("");
  }

  if (classified.skip.length > 0) {
    console.log(
      chalk.gray("  ○ Skipping (not found, protected, or not Trellis-owned):"),
    );
    for (const item of classified.skip.slice(0, 3)) {
      console.log(chalk.gray(`    ${item.from}`));
    }
    if (classified.skip.length > 3) {
      console.log(chalk.gray(`    ... and ${classified.skip.length - 3} more`));
    }
    console.log("");
  }
}

/**
 * Prompt user for migration action on a single item.
 *
 * Design notes:
 * - Default is `backup-rename`: safest — preserves user's content as a .backup
 *   alongside the rename, so Enter-to-continue never destroys work or leaves
 *   stale paths behind.
 * - "Skip" leaves a stale old path that won't be cleaned by later updates —
 *   warn explicitly so users understand the consequence.
 * - Show manifest description + why-flagged so users can make an informed
 *   choice without needing to dig through the diff.
 */
async function promptMigrationAction(
  item: MigrationItem,
): Promise<MigrationAction> {
  const headline =
    item.type === "rename"
      ? `${chalk.cyan(item.from)} → ${chalk.green(item.to)}`
      : `${chalk.red("Delete")} ${chalk.cyan(item.from)}`;

  const description =
    item.description ?? "No description provided in manifest.";

  // Actions with inline guidance so users see the trade-off per choice.
  const renameLabel =
    item.type === "rename"
      ? "[r] Rename anyway — use if the file is unchanged, or any edits are fine to move as-is"
      : "[d] Delete anyway — use if you don't need this file (already migrated to replacement)";
  const backupLabel =
    item.type === "rename"
      ? "[b] Backup original, then proceed — SAFEST: writes <new-path>.backup with your current content, then renames"
      : "[b] Backup original, then proceed — SAFEST: writes <path>.backup with your current content, then deletes";
  const skipLabel =
    item.type === "rename"
      ? "[s] Skip — leaves the old path in place (you'll see it flagged on future updates until cleaned up manually)"
      : "[s] Skip — keeps the deprecated file (you'll see it flagged on future updates until cleaned up manually)";

  // Prefer the per-migration `reason` (version-specific context authored in the
  // manifest) over a generic fallback. Hardcoding version-specific hints here
  // rots fast — every release gets a new set of edge cases.
  const whyFlagged = item.reason
    ? chalk.gray(
        item.reason
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n"),
      )
    : chalk.gray(
        `  Why prompted: file content doesn't match the Trellis template hash\n` +
          `  for this path — usually local customization. If unsure, pick [b].`,
      );

  const message = [
    headline,
    "",
    chalk.bold("  What:") + " " + description,
    whyFlagged,
    "",
    chalk.bold("  Choose:"),
  ].join("\n");

  const { choice } = await inquirer.prompt<{ choice: MigrationAction }>([
    {
      type: "list",
      name: "choice",
      message,
      choices: [
        { name: backupLabel, value: "backup-rename" as MigrationAction },
        { name: renameLabel, value: "rename" as MigrationAction },
        { name: skipLabel, value: "skip" as MigrationAction },
      ],
      default: "backup-rename",
    },
  ]);

  return choice;
}

/**
 * Sort migrations for safe execution order
 * - rename-dir with deeper paths first (to handle nested directories)
 * - rename-dir before rename/delete
 *
 * @internal Exported for testing only
 */
export function sortMigrationsForExecution(
  migrations: MigrationItem[],
): MigrationItem[] {
  return [...migrations].sort((a, b) => {
    // rename-dir should be sorted by path depth (deeper first)
    if (a.type === "rename-dir" && b.type === "rename-dir") {
      const aDepth = a.from.split("/").length;
      const bDepth = b.from.split("/").length;
      return bDepth - aDepth; // Deeper paths first
    }
    // rename-dir before rename/delete (directories first)
    if (a.type === "rename-dir" && b.type !== "rename-dir") return -1;
    if (a.type !== "rename-dir" && b.type === "rename-dir") return 1;
    return 0;
  });
}

/**
 * Execute classified migrations
 *
 * @param options.force - Force migrate modified files without asking
 * @param options.skipAll - Skip all modified files without asking
 * If neither is set, prompts interactively for modified files
 */
export async function executeMigrations(
  classified: ClassifiedMigrations,
  cwd: string,
  options: { force?: boolean; skipAll?: boolean; createNew?: boolean },
  templates: Map<string, string>,
): Promise<MigrationResult> {
  const result: MigrationResult = {
    renamed: 0,
    deleted: 0,
    skipped: 0,
    conflicts: classified.conflict.length,
  };

  // Sort migrations for safe execution order
  const sortedAuto = sortMigrationsForExecution(classified.auto);

  // 1. Execute auto migrations (unmodified files and directories)
  for (const item of sortedAuto) {
    if (item.type === "rename" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);

      // Ensure target directory exists
      fs.mkdirSync(path.dirname(newPath), { recursive: true });
      fs.renameSync(oldPath, newPath);

      // Update hash tracking
      renameHash(cwd, item.from, item.to);

      // Make executable if it's a script
      if (item.to.endsWith(".sh") || item.to.endsWith(".py")) {
        fs.chmodSync(newPath, "755");
      }

      // Clean up empty source directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.renamed++;
    } else if (item.type === "rename-dir" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);
      const oldPrefix = item.from.endsWith("/") ? item.from : item.from + "/";
      const newPrefix = item.to.endsWith("/") ? item.to : item.to + "/";

      // Target already exists and already holds canonical, current-version
      // content (e.g. Codex/Gemini already wrote the shared `.agents/skills/`
      // root before Pi's legacy `.pi/skills/` copy gets retired). Renaming
      // the source in would clobber good content with older/differently-
      // flavored bytes, so just drop the now-redundant source instead (#447).
      if (
        fs.existsSync(newPath) &&
        dirMatchesCurrentTemplates(cwd, item.to, templates)
      ) {
        removeDirectoryRecursive(oldPath);

        const loaded = loadHashesChecked(cwd);
        if (
          loaded.status === "corrupt" ||
          loaded.status === "unsupported_version"
        ) {
          throw new Error(
            `Refusing to update ${loaded.path}: ${loaded.message}`,
          );
        }
        const hashes = loaded.hashes;
        const updatedHashes: TemplateHashes = {};
        for (const [hashPath, hashValue] of Object.entries(hashes)) {
          if (hashPath.startsWith(oldPrefix)) continue; // source retired
          updatedHashes[hashPath] = hashValue;
        }
        saveHashes(cwd, updatedHashes, loaded.userDeleted);

        result.deleted++;
        continue;
      }

      // If target exists (safe to replace, already checked in classification)
      // delete it first before renaming
      if (fs.existsSync(newPath)) {
        removeDirectoryRecursive(newPath);
      }

      // Ensure parent directory exists
      fs.mkdirSync(path.dirname(newPath), { recursive: true });

      // Rename the entire directory (includes all user files)
      fs.renameSync(oldPath, newPath);

      // Batch update hash tracking for all files in the directory
      const loaded = loadHashesChecked(cwd);
      if (
        loaded.status === "corrupt" ||
        loaded.status === "unsupported_version"
      ) {
        throw new Error(`Refusing to update ${loaded.path}: ${loaded.message}`);
      }
      const hashes = loaded.hashes;
      const nextUserDeleted = new Set<string>(loaded.userDeleted);

      const updatedHashes: TemplateHashes = {};
      for (const [hashPath, hashValue] of Object.entries(hashes)) {
        if (hashPath.startsWith(oldPrefix)) {
          // Rename path: old prefix -> new prefix
          const newHashPath = newPrefix + hashPath.slice(oldPrefix.length);
          updatedHashes[newHashPath] = hashValue;
          nextUserDeleted.delete(toPosix(newHashPath));
        } else if (hashPath.startsWith(newPrefix)) {
          // Skip old hashes from deleted target directory
          // (they will be replaced by renamed source files)
          continue;
        } else {
          // Keep unchanged
          updatedHashes[hashPath] = hashValue;
        }
      }
      saveHashes(cwd, updatedHashes, nextUserDeleted);

      result.renamed++;
    } else if (item.type === "delete") {
      const filePath = path.join(cwd, item.from);
      fs.unlinkSync(filePath);

      // Remove from hash tracking
      removeHash(cwd, item.from);

      // Clean up empty directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.deleted++;
    }
  }

  // 2. Handle confirm items (modified files)
  // Note: All files are already backed up by createMigrationBackup before execution
  for (const item of classified.confirm) {
    let action: MigrationAction;

    if (options.force) {
      // Force mode: proceed (already backed up)
      action = "rename";
    } else if (options.skipAll || options.createNew) {
      // Non-interactive safe modes: skip modified migrations rather than hanging on prompt
      action = "skip";
    } else {
      // Default: interactive prompt
      action = await promptMigrationAction(item);
    }

    if (action === "skip") {
      result.skipped++;
      continue;
    }

    // For `backup-rename`, leave an inline .backup copy of the user's modified
    // original next to the new location (for rename) or in place (for delete).
    // This is in addition to the full project snapshot at .trellis/.backup-*/;
    // the inline copy is more discoverable when the user wants to diff or merge
    // their customizations against the new template.
    if (item.type === "rename" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);

      fs.mkdirSync(path.dirname(newPath), { recursive: true });

      if (action === "backup-rename") {
        // Copy original alongside the new path before the rename overwrites nothing
        // (target dir is guaranteed fresh since `conflict` is handled elsewhere).
        fs.copyFileSync(oldPath, newPath + ".backup");
      }

      fs.renameSync(oldPath, newPath);
      renameHash(cwd, item.from, item.to);

      if (item.to.endsWith(".sh") || item.to.endsWith(".py")) {
        fs.chmodSync(newPath, "755");
      }

      // Clean up empty source directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.renamed++;
    } else if (item.type === "delete") {
      const filePath = path.join(cwd, item.from);

      if (action === "backup-rename") {
        // Keep a .backup copy in place before deletion so the user can recover
        // inline without digging through .trellis/.backup-*/.
        fs.copyFileSync(filePath, filePath + ".backup");
      }

      fs.unlinkSync(filePath);
      removeHash(cwd, item.from);

      // Clean up empty directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.deleted++;
    }
  }

  // 3. Skip count already tracked (old files not found)
  result.skipped += classified.skip.length;

  return result;
}

/**
 * Print migration result summary
 */
export function printMigrationResult(result: MigrationResult): void {
  const parts: string[] = [];

  if (result.renamed > 0) {
    parts.push(`${result.renamed} renamed`);
  }
  if (result.deleted > 0) {
    parts.push(`${result.deleted} deleted`);
  }
  if (result.skipped > 0) {
    parts.push(`${result.skipped} skipped`);
  }
  if (result.conflicts > 0) {
    parts.push(
      `${result.conflicts} conflict${result.conflicts > 1 ? "s" : ""}`,
    );
  }

  if (parts.length > 0) {
    console.log(chalk.cyan(`Migration complete: ${parts.join(", ")}`));
  }
}

/**
 * One-time 0.2.0 migration: rename `traces-*.md` → `journal-*.md` in every
 * developer workspace directory.
 *
 * Never overwrites an existing `journal-N.md`: a newer session may already
 * have created it, and `.trellis/workspace/` is excluded from the update
 * backup (see `BACKUP_EXCLUDE_PATTERNS`), so clobbering it would be
 * unrecoverable data loss. Conflicting `traces-N.md` files are left in place
 * and reported instead.
 */
export function renameTracesToJournal(workspaceDir: string): {
  renamed: number;
  skipped: string[];
} {
  const skipped: string[] = [];
  let renamed = 0;
  if (!fs.existsSync(workspaceDir)) return { renamed, skipped };

  for (const dev of fs.readdirSync(workspaceDir)) {
    const devPath = path.join(workspaceDir, dev);
    if (!fs.statSync(devPath).isDirectory()) continue;

    for (const file of fs.readdirSync(devPath)) {
      if (!(file.startsWith("traces-") && file.endsWith(".md"))) continue;
      const oldPath = path.join(devPath, file);
      const newPath = path.join(devPath, file.replace("traces-", "journal-"));
      if (fs.existsSync(newPath)) {
        skipped.push(oldPath);
        continue;
      }
      fs.renameSync(oldPath, newPath);
      renamed++;
    }
  }

  return { renamed, skipped };
}
