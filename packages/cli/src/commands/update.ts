import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import inquirer from "inquirer";

import { DIR_NAMES, PATHS } from "../constants/paths.js";
import type { AITool } from "../types/ai-tools.js";
import { VERSION } from "../constants/version.js";
import {
  getMigrationsForVersion,
  getAllMigrations,
  getMigrationMetadata,
  getConfigSectionsAddedBetween,
} from "../migrations/index.js";
import type { ClassifiedMigrations } from "../types/migration.js";
import {
  commitHashManifestChanges,
  loadHashesChecked,
  saveHashes,
} from "../utils/template-hash.js";
import { toPosix } from "../utils/posix.js";
import { compareVersions } from "../utils/compare-versions.js";
import { setupProxy } from "../utils/proxy.js";
import { getConfiguredPlatforms } from "../configurators/index.js";
import { printZcodeSetupHint } from "../configurators/zcode.js";
import { ensureGitattributes } from "../configurators/workflow.js";
import { pruneOrphanManifestKeys } from "../utils/manifest-prune.js";
import {
  DEFAULT_MAX_UPDATE_BACKUPS,
  loadUpdateMaxBackups,
  pruneOldBackups,
} from "./update-backup.js";
import { formatUnifiedDiff, printFileDiff } from "./update-diff.js";
import {
  collectShadowedLegacySkills,
  executeShadowedLegacySkillDeletes,
  printShadowedLegacySkillsSummary,
  type ShadowedLegacySkillClassified,
} from "./update-legacy-skills.js";
import {
  installWorktreeBootstrapHook,
  syncLinkedWorktreeCustomizations,
} from "../utils/worktree-bootstrap.js";
import type { UpdateOptions } from "./update/types.js";
import {
  applyConfigSectionsAdded,
  collectPendingConfigSections,
  extractConfigSection,
  loadUpdateSkipPaths,
  preserveExistingConfigScalar,
} from "./update/config-and-managed.js";
import {
  createFullBackupAsync,
  getInstalledVersion,
  getLatestNpmVersion,
  shouldExcludeFromBackup,
  updateVersionFile,
} from "./update/snapshot-backup.js";
import {
  analyzeChanges,
  collectTemplateFiles,
  collectUnchangedFileHashRepairs,
  deduplicateSymlinkAliasTemplates,
  needsCodexUpgrade,
  printChangeSummary,
  pruneStaleAliasHashes,
  resolveCanonicalPath,
} from "./update/template-collector.js";
import {
  classifyMigrations,
  collectOrphanedMigrations,
  collectSafeFileDeletes,
  dirHasManifestEntries,
  executeMigrations,
  printMigrationResult,
  printMigrationSummary,
  printSafeFileDeleteSummary,
  renameTracesToJournal,
  sortMigrationsForExecution,
  executeSafeFileDeletes,
} from "./update/migrations-runner.js";
import {
  applyTemplateWrites,
  commitUpdatedHashes,
  createMigrationTaskIfNeeded,
  printBreakingGateHardStop,
  printPostUpdateBreakingBanner,
  printPreConfirmBreakingBanner,
  printUpdateSummary,
  printVersionStatus,
} from "./update/apply-and-reporting.js";

export {
  cleanupEmptyDirs,
  TRELLIS_BLOCK_END,
  TRELLIS_BLOCK_START,
} from "../utils/managed-paths.js";
export {
  DEFAULT_MAX_UPDATE_BACKUPS,
  loadUpdateMaxBackups,
  pruneOldBackups,
  formatUnifiedDiff,
  collectShadowedLegacySkills,
  executeShadowedLegacySkillDeletes,
  type ShadowedLegacySkillClassified,
  type UpdateOptions,
  loadUpdateSkipPaths,
  extractConfigSection,
  collectPendingConfigSections,
  applyConfigSectionsAdded,
  preserveExistingConfigScalar,
  resolveCanonicalPath,
  deduplicateSymlinkAliasTemplates,
  pruneStaleAliasHashes,
  shouldExcludeFromBackup,
  dirHasManifestEntries,
  classifyMigrations,
  sortMigrationsForExecution,
  executeMigrations,
  renameTracesToJournal,
};

export async function update(options: UpdateOptions): Promise<void> {
  const cwd = process.cwd();

  // Check if Trellis is initialized
  if (!fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW))) {
    console.log(chalk.red("Error: Trellis not initialized in this directory."));
    console.log(chalk.gray("Run 'trellis init' first."));
    return;
  }

  console.log(chalk.cyan("\nTrellis Update"));
  console.log(chalk.cyan("══════════════\n"));

  // Set up proxy before any network calls (npm version check)
  setupProxy();

  // Get versions
  const projectVersion = getInstalledVersion(cwd);
  const cliVersion = VERSION;
  const latestNpmVersion = await getLatestNpmVersion();

  // Version comparison
  const cliVsProject = compareVersions(cliVersion, projectVersion);
  const cliVsNpm = latestNpmVersion
    ? compareVersions(cliVersion, latestNpmVersion)
    : 0;

  if (
    !printVersionStatus(
      projectVersion,
      cliVersion,
      latestNpmVersion,
      cliVsProject,
      cliVsNpm,
      options.allowDowngrade === true,
    )
  ) {
    return;
  }

  // Migration metadata is displayed at the end to prevent scrolling off screen

  // Load template hashes for modification detection — abort on corrupt or
  // unsupported manifests instead of silently wiping them.
  const loadedHashes = loadHashesChecked(cwd);
  if (
    loadedHashes.status === "corrupt" ||
    loadedHashes.status === "unsupported_version"
  ) {
    console.log(
      chalk.red(
        `Error: Cannot read .trellis/.template-hashes.json: ${loadedHashes.message}`,
      ),
    );
    console.log(
      chalk.gray(
        "Repair or remove .trellis/.template-hashes.json (or restore from git / .trellis/.backup-*) before re-running 'trellis update'.",
      ),
    );
    process.exitCode = 1;
    return;
  }
  let hashes = loadedHashes.hashes;
  const userDeleted = loadedHashes.userDeleted;
  const zcodeConfigured = getConfiguredPlatforms(cwd).has("zcode");
  const isFirstHashTracking = Object.keys(hashes).length === 0;

  // Handle unknown version - skip regular migrations but safe-file-delete still runs
  const isUnknownVersion = projectVersion === "unknown";
  if (isUnknownVersion) {
    console.log(
      chalk.yellow(
        "⚠️  No version file found. Skipping migrations — run trellis init to fix.",
      ),
    );
    console.log(chalk.gray("   Template updates will still be applied."));
    console.log(
      chalk.gray("   Safe file cleanup will still run (hash-verified).\n"),
    );
  }

  // Detect legacy Codex (has .agents/skills/ tracked by Trellis but no .codex/)
  // NOTE: this MUST happen before pruneOrphanManifestKeys below, since the
  // detector reads the raw manifest looking for .agents/skills/ markers that
  // the prune step would otherwise consider orphans (codex hasn't been added
  // to configuredPlatforms yet at this point).
  const codexUpgradeNeeded = needsCodexUpgrade(cwd, hashes);
  if (codexUpgradeNeeded) {
    console.log(
      chalk.yellow(
        "  Legacy Codex detected: .agents/skills/ tracked without .codex/ — will create .codex/ directory",
      ),
    );
  }

  // Self-heal poisoned manifests: prune entries that no current platform
  // configurator owns. This silently removes user-owned paths that early
  // buggy versions of `trellis init` over-hashed (e.g. .codex/sessions/*).
  // Include codex in known-platforms when codexUpgradeNeeded so legacy Codex
  // markers under .agents/skills/ survive into the upgrade flow.
  {
    const configuredPlatforms = new Set<AITool>(getConfiguredPlatforms(cwd));
    if (codexUpgradeNeeded) configuredPlatforms.add("codex");
    const prune = pruneOrphanManifestKeys(
      cwd,
      [...configuredPlatforms],
      hashes,
      { persist: false },
    );
    if (prune.pruned.length > 0) {
      console.log(
        chalk.gray(
          `   Pruned ${prune.pruned.length} orphan manifest entries from .template-hashes.json`,
        ),
      );
      hashes = prune.hashes;
      saveHashes(cwd, hashes, userDeleted);
    }
  }

  // For breaking releases with recommendMigrate + --migrate, bypass update.skip
  // across the board (safe-file-delete, new file writes, template updates).
  const breakingBypass =
    options.migrate === true &&
    cliVsProject > 0 &&
    projectVersion !== "unknown" &&
    (() => {
      const md = getMigrationMetadata(projectVersion, cliVersion);
      return md.breaking && md.recommendMigrate;
    })();

  // Collect templates (used for both migration classification and change analysis)
  const templates = await collectTemplateFiles(
    cwd,
    codexUpgradeNeeded ? new Set<AITool>(["codex"]) : undefined,
    breakingBypass,
  );

  // Load update.skip paths (used for both safe-file-delete and template collection)
  const skipPaths = loadUpdateSkipPaths(cwd);

  // Collect safe-file-delete items from ALL manifests (hash match is the safety net)
  // This runs regardless of version — unknown version still gets safe cleanup
  const allMigrations = getAllMigrations();
  const safeFileDeletes = collectSafeFileDeletes(
    allMigrations,
    cwd,
    skipPaths,
    new Set(templates.keys()),
    breakingBypass,
  );
  const hasSafeDeletes =
    safeFileDeletes.filter((c) => c.action === "delete").length > 0;

  // Detect stale legacy skill dirs shadowing `.agents/skills/trellis-*`
  const shadowedLegacySkills = collectShadowedLegacySkills(
    cwd,
    templates,
    hashes,
    skipPaths,
  );
  const hasShadowedLegacySkills = shadowedLegacySkills.some(
    (c) => c.action === "delete",
  );

  // Check for pending regular migrations (skip if unknown version)
  let pendingMigrations = isUnknownVersion
    ? []
    : getMigrationsForVersion(projectVersion, cliVersion);

  // Also check for "orphaned" migrations - where source still exists but target does not
  const orphanedMigrations = collectOrphanedMigrations(
    allMigrations,
    pendingMigrations,
    cwd,
  );
  if (orphanedMigrations.length > 0) {
    console.log(
      chalk.yellow("⚠️  Detected incomplete migrations from previous updates:"),
    );
    for (const item of orphanedMigrations) {
      console.log(chalk.yellow(`    ${item.from} → ${item.to}`));
    }
    console.log("");
    pendingMigrations = [...pendingMigrations, ...orphanedMigrations];
  }

  const hasMigrations = pendingMigrations.length > 0;
  let classifiedMigrations: ClassifiedMigrations | null = null;

  if (hasMigrations) {
    console.log(chalk.cyan("Analyzing migrations...\n"));
    classifiedMigrations = classifyMigrations(
      pendingMigrations,
      cwd,
      hashes,
      templates,
    );
    printMigrationSummary(classifiedMigrations);

    // Hard-stop: pending rename/delete work from a breaking release requires --migrate.
    const pendingMigrationCount =
      classifiedMigrations.auto.length +
      classifiedMigrations.confirm.length +
      classifiedMigrations.conflict.length;

    if (
      pendingMigrationCount > 0 &&
      !options.migrate &&
      !options.dryRun &&
      cliVsProject > 0 &&
      projectVersion !== "unknown"
    ) {
      const gateMetadata = getMigrationMetadata(projectVersion, cliVersion);
      if (gateMetadata.breaking && gateMetadata.recommendMigrate) {
        printBreakingGateHardStop(projectVersion, cliVersion);
        process.exit(1);
      }
    }

    if (!options.migrate) {
      const autoCount = classifiedMigrations.auto.length;
      const confirmCount = classifiedMigrations.confirm.length;
      if (autoCount > 0 || confirmCount > 0) {
        console.log(
          chalk.gray(
            `Tip: Use --migrate to apply migrations (prompts for modified files).`,
          ),
        );
        if (confirmCount > 0) {
          console.log(
            chalk.gray(
              `     Use --migrate -f to force all, or --migrate -s to skip modified.\n`,
            ),
          );
        } else {
          console.log("");
        }
      }
    }
  }

  if (safeFileDeletes.length > 0) {
    printSafeFileDeleteSummary(safeFileDeletes);
  }
  if (shadowedLegacySkills.length > 0) {
    printShadowedLegacySkillsSummary(shadowedLegacySkills);
  }

  // Deduplicate templates that resolve to the same physical target via symlinks
  const { templates: effectiveTemplates, skippedAliases } =
    deduplicateSymlinkAliasTemplates(cwd, templates, hashes);

  // Analyze changes (pass hashes + userDeleted for modification/deletion detection)
  const changes = analyzeChanges(cwd, hashes, effectiveTemplates, userDeleted);
  const unchangedFileHashRepairs = collectUnchangedFileHashRepairs(
    changes,
    hashes,
  );

  printChangeSummary(changes);
  if (skippedAliases.length > 0) {
    console.log(
      chalk.gray(
        `  Skipped ${skippedAliases.length} symlink alias template(s) already covered by canonical target.`,
      ),
    );
    console.log("");
  }

  if (isFirstHashTracking && changes.changedFiles.length > 0) {
    console.log(chalk.cyan("ℹ️  First update with hash tracking enabled."));
    console.log(
      chalk.gray(
        "   Changed files shown above may not be actual user modifications.",
      ),
    );
    console.log(
      chalk.gray(
        "   After this update, hash tracking will accurately detect changes.\n",
      ),
    );
  }

  if (!options.dryRun) {
    ensureGitattributes(cwd);
  }

  const isUpgrade = cliVsProject > 0;
  const isDowngrade = cliVsProject < 0;
  const isSameVersion = cliVsProject === 0;

  const hasPendingMigrations =
    options.migrate &&
    classifiedMigrations &&
    (classifiedMigrations.auto.length > 0 ||
      classifiedMigrations.confirm.length > 0);

  const pendingConfigSections =
    isUpgrade && projectVersion !== "unknown"
      ? collectPendingConfigSections(
          getConfigSectionsAddedBetween(projectVersion, cliVersion),
          cwd,
          templates,
        )
      : [];
  const hasPendingConfigSections = pendingConfigSections.length > 0;

  if (hasPendingConfigSections) {
    console.log(chalk.cyan("  Config sections to add:"));
    for (const entry of pendingConfigSections) {
      console.log(
        chalk.green(`    + "${entry.sectionHeading}" → ${entry.file}`),
      );
    }
    console.log("");
  }

  if (
    changes.newFiles.length === 0 &&
    changes.autoUpdateFiles.length === 0 &&
    changes.changedFiles.length === 0 &&
    !hasPendingMigrations &&
    !hasSafeDeletes &&
    !hasShadowedLegacySkills &&
    !hasPendingConfigSections
  ) {
    const userDeletedToPrune = changes.userDeletedFiles
      .filter((file) => hashes[toPosix(file.relativePath)] !== undefined)
      .map((file) => file.relativePath);
    if (
      !options.dryRun &&
      (unchangedFileHashRepairs.size > 0 || userDeletedToPrune.length > 0)
    ) {
      commitHashManifestChanges(
        cwd,
        unchangedFileHashRepairs,
        userDeletedToPrune,
      );
    }
    if (!options.dryRun && skippedAliases.length > 0) {
      pruneStaleAliasHashes(cwd, skippedAliases);
    }
    if (!options.dryRun) {
      installWorktreeBootstrapHook(cwd);
      syncLinkedWorktreeCustomizations(cwd);
    }

    if (isSameVersion) {
      console.log(chalk.green("✓ Already up to date!"));
    } else {
      if (!options.dryRun) {
        updateVersionFile(cwd);
      }
      if (isUpgrade) {
        console.log(
          chalk.green(
            `✓ No file changes needed for ${projectVersion} → ${cliVersion}`,
          ),
        );
      } else if (isDowngrade) {
        console.log(
          chalk.green(
            `✓ No file changes needed for ${projectVersion} → ${cliVersion} (downgrade)`,
          ),
        );
      }
    }
    if (zcodeConfigured) printZcodeSetupHint();
    return;
  }

  if (isUpgrade) {
    console.log(
      chalk.green(`This will UPGRADE: ${projectVersion} → ${cliVersion}\n`),
    );
  } else if (isDowngrade) {
    console.log(
      chalk.red(`⚠️  This will DOWNGRADE: ${projectVersion} → ${cliVersion}\n`),
    );
  }

  if (cliVsProject > 0 && projectVersion !== "unknown") {
    printPreConfirmBreakingBanner(
      getMigrationMetadata(projectVersion, cliVersion),
      options,
      breakingBypass,
      skipPaths,
      safeFileDeletes,
    );
  }

  if (options.diff && changes.changedFiles.length > 0) {
    console.log(chalk.cyan("--- Diffs for modified files ---\n"));
    for (const file of changes.changedFiles) {
      printFileDiff(file);
      console.log("");
    }
  }

  if (options.dryRun) {
    console.log(chalk.gray("[Dry run] No changes made."));
    return;
  }

  if (!options.force && !options.skipAll && !options.createNew) {
    const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
      {
        type: "confirm",
        name: "proceed",
        message: "Proceed?",
        default: true,
      },
    ]);

    if (!proceed) {
      console.log(chalk.yellow("Update cancelled."));
      return;
    }
  }

  const backupDir = await createFullBackupAsync(cwd);
  if (backupDir) {
    console.log(
      chalk.gray(`\nBackup created: ${path.relative(cwd, backupDir)}/`),
    );
  }

  if (options.migrate && classifiedMigrations) {
    const migrationResult = await executeMigrations(
      classifiedMigrations,
      cwd,
      {
        force: options.force,
        skipAll: options.skipAll,
        createNew: options.createNew,
      },
      templates,
    );
    printMigrationResult(migrationResult);

    const workspaceDir = path.join(cwd, PATHS.WORKSPACE);
    const { renamed: journalRenamed, skipped: journalSkipped } =
      renameTracesToJournal(workspaceDir);
    if (journalRenamed > 0) {
      console.log(
        chalk.cyan(`Renamed ${journalRenamed} traces file(s) to journal`),
      );
    }
    for (const oldPath of journalSkipped) {
      console.warn(
        chalk.yellow(
          `Kept ${path.relative(cwd, oldPath)}: its journal target already exists`,
        ),
      );
    }
  }

  let safeDeleted = 0;
  if (hasSafeDeletes) {
    safeDeleted = executeSafeFileDeletes(safeFileDeletes, cwd);
    if (safeDeleted > 0) {
      console.log(
        chalk.cyan(`\nCleaned up ${safeDeleted} deprecated command file(s)`),
      );
    }
  }

  let shadowedSkillsDeleted = 0;
  if (hasShadowedLegacySkills) {
    shadowedSkillsDeleted = executeShadowedLegacySkillDeletes(
      shadowedLegacySkills,
      cwd,
    );
    if (shadowedSkillsDeleted > 0) {
      console.log(
        chalk.cyan(
          `\nCleaned up ${shadowedSkillsDeleted} shadowed legacy skill dir(s)`,
        ),
      );
    }
  }

  const writes = await applyTemplateWrites(changes, options);

  let configSectionsAppended = 0;
  if (pendingConfigSections.length > 0) {
    const { appended } = applyConfigSectionsAdded(
      pendingConfigSections,
      cwd,
      templates,
    );
    configSectionsAppended = appended;
  }

  commitUpdatedHashes(cwd, changes, unchangedFileHashRepairs);
  if (skippedAliases.length > 0) {
    pruneStaleAliasHashes(cwd, skippedAliases);
  }
  updateVersionFile(cwd);
  if (!options.dryRun) {
    installWorktreeBootstrapHook(cwd);
    syncLinkedWorktreeCustomizations(cwd);
  }

  const maxBackups = loadUpdateMaxBackups(cwd);
  const prunedBackups = backupDir
    ? pruneOldBackups(cwd, maxBackups, backupDir)
    : [];

  printUpdateSummary({
    cwd,
    projectVersion,
    cliVersion,
    isDowngrade,
    writes,
    safeDeleted,
    shadowedSkillsDeleted,
    shadowedLegacySkills,
    configSectionsAppended,
    backupDir,
    prunedBackups,
    maxBackups,
  });

  if (cliVsProject > 0 && projectVersion !== "unknown") {
    const metadata = getMigrationMetadata(projectVersion, cliVersion);
    createMigrationTaskIfNeeded(cwd, projectVersion, cliVersion, metadata);
  }

  if (zcodeConfigured) printZcodeSetupHint();

  if (cliVsProject > 0 && projectVersion !== "unknown") {
    printPostUpdateBreakingBanner(
      getMigrationMetadata(projectVersion, cliVersion),
      options,
    );
  }
}
