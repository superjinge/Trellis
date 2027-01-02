import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import inquirer from "inquirer";

import { writeFileAtomicAsync } from "../../utils/atomic-write.js";
import { runWithConcurrency } from "../../utils/file-writer.js";
import { DIR_NAMES } from "../../constants/paths.js";
import { emptyTaskJson } from "../../utils/task-json.js";
import { toPosix } from "../../utils/posix.js";
import {
  commitHashManifestChanges,
  loadHashesChecked,
} from "../../utils/template-hash.js";
import { printFileDiff } from "../update-diff.js";
import type { ShadowedLegacySkillClassified } from "../update-legacy-skills.js";
import type {
  AggregatedMigrationMetadata,
  ChangeAnalysis,
  ConflictAction,
  FileChange,
  SafeFileDeleteClassified,
  TemplateWriteResult,
  UpdateOptions,
} from "./types.js";

/**
 * Prompt user for conflict resolution
 */
export async function promptConflictResolution(
  file: FileChange,
  options: UpdateOptions,
  applyToAll: { action: ConflictAction | null },
): Promise<ConflictAction> {
  // If we have a batch action, use it
  if (applyToAll.action) {
    return applyToAll.action;
  }

  // Check command-line options
  if (options.force) {
    return "overwrite";
  }
  if (options.skipAll) {
    return "skip";
  }
  if (options.createNew) {
    return "create-new";
  }

  // Interactive prompt loop (supports inspecting unified diff before choosing)
  for (;;) {
    const { action } = await inquirer.prompt<{ action: string }>([
      {
        type: "list",
        name: "action",
        message: `${file.relativePath} has changes.`,
        choices: [
          {
            name: "[d] Show diff - Preview differences before deciding",
            value: "diff",
          },
          {
            name: "[1] Overwrite - Replace with new version",
            value: "overwrite",
          },
          { name: "[2] Skip - Keep your current version", value: "skip" },
          {
            name: "[3] Create copy - Save new version as .new",
            value: "create-new",
          },
          { name: "[a] Apply Overwrite to all", value: "overwrite-all" },
          { name: "[s] Apply Skip to all", value: "skip-all" },
          { name: "[n] Apply Create copy to all", value: "create-new-all" },
        ],
        default: "skip",
      },
    ]);

    if (action === "diff") {
      console.log("");
      printFileDiff(file, 400);
      console.log("");
      continue;
    }

    if (action === "overwrite-all") {
      applyToAll.action = "overwrite";
      return "overwrite";
    }
    if (action === "skip-all") {
      applyToAll.action = "skip";
      return "skip";
    }
    if (action === "create-new-all") {
      applyToAll.action = "create-new";
      return "create-new";
    }

    return action as ConflictAction;
  }
}

type RollbackEntry =
  | { kind: "created"; filePath: string }
  | { kind: "overwritten"; filePath: string; prevContent: Buffer; prevMode: number };

function isExecutableTemplate(relativePath: string): boolean {
  return relativePath.endsWith(".sh") || relativePath.endsWith(".py");
}

function isDurableStateFile(relativePath: string): boolean {
  return toPosix(relativePath) === `${DIR_NAMES.WORKFLOW}/config.yaml`;
}

async function rollbackBatch(entries: readonly RollbackEntry[]): Promise<void> {
  const results = await Promise.allSettled(
    entries.map(async (entry) => {
      if (entry.kind === "created") {
        try {
          await fs.promises.unlink(entry.filePath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        return;
      }
      await writeFileAtomicAsync(entry.filePath, entry.prevContent);
      await fs.promises.chmod(entry.filePath, entry.prevMode);
    }),
  );
  for (let i = 0; i < results.length; i++) {
    const res = results[i];
    if (res.status === "rejected") {
      const msg =
        res.reason instanceof Error ? res.reason.message : String(res.reason);
      console.warn(
        chalk.yellow(
          `Warning: rollback failed for ${entries[i].filePath}: ${msg}`,
        ),
      );
    }
  }
}

async function overwriteWithRollback(
  file: FileChange,
  rollback: RollbackEntry[],
): Promise<void> {
  const [prevContent, stat] = await Promise.all([
    fs.promises.readFile(file.path),
    fs.promises.stat(file.path),
  ]);
  rollback.push({
    kind: "overwritten",
    filePath: file.path,
    prevContent,
    prevMode: stat.mode & 0o777,
  });
  // Durable state files (`config.yaml`) always use temp+rename atomic writes;
  // pure template files use direct async write backed by in-batch rollback +
  // the pre-update snapshot backup to avoid doubling APFS rename overhead.
  if (isDurableStateFile(file.relativePath)) {
    await writeFileAtomicAsync(file.path, file.newContent);
  } else {
    await fs.promises.writeFile(file.path, file.newContent);
  }
  if (isExecutableTemplate(file.relativePath)) {
    await fs.promises.chmod(file.path, "755");
  }
}

/**
 * Write new, auto-updated, and conflict-resolved template files to disk using
 * deduplicated parent `mkdir` calls, bounded-concurrency async I/O,
 * deterministic output ordering, and best-effort atomic batch rollback on error.
 */
export async function applyTemplateWrites(
  changes: ChangeAnalysis,
  options: UpdateOptions,
): Promise<TemplateWriteResult> {
  let added = 0;
  let autoUpdated = 0;
  let updated = 0;
  let skipped = 0;
  let createdNew = 0;
  const createdDirs = new Set<string>();
  const rollback: RollbackEntry[] = [];

  try {
    // Add new files
    if (changes.newFiles.length > 0) {
      console.log(chalk.blue("\nAdding new files..."));
      const dirsToCreate: string[] = [];
      for (const file of changes.newFiles) {
        const dir = path.resolve(path.dirname(file.path));
        if (!createdDirs.has(dir)) {
          createdDirs.add(dir);
          dirsToCreate.push(dir);
        }
      }
      await runWithConcurrency(dirsToCreate, async (dir) => {
        await fs.promises.mkdir(dir, { recursive: true });
      });

      await runWithConcurrency(changes.newFiles, async (file) => {
        rollback.push({ kind: "created", filePath: file.path });
        await fs.promises.writeFile(file.path, file.newContent);
        if (isExecutableTemplate(file.relativePath)) {
          await fs.promises.chmod(file.path, "755");
        }
      });

      for (const file of changes.newFiles) {
        console.log(chalk.green(`  + ${file.relativePath}`));
        added++;
      }
    }

    // Auto-update files (template updated, user didn't modify)
    if (changes.autoUpdateFiles.length > 0) {
      console.log(chalk.blue("\nAuto-updating template files..."));
      await runWithConcurrency(changes.autoUpdateFiles, async (file) => {
        await overwriteWithRollback(file, rollback);
      });

      for (const file of changes.autoUpdateFiles) {
        console.log(chalk.cyan(`  ↑ ${file.relativePath}`));
        autoUpdated++;
      }
    }

    // Handle changed files
    if (changes.changedFiles.length > 0) {
      console.log(chalk.blue("\n--- Resolving conflicts ---\n"));

      const nonInteractive =
        options.force === true ||
        options.skipAll === true ||
        options.createNew === true;

      if (nonInteractive) {
        const action: ConflictAction = options.force
          ? "overwrite"
          : options.skipAll
            ? "skip"
            : "create-new";

        if (action === "overwrite") {
          await runWithConcurrency(changes.changedFiles, async (file) => {
            await overwriteWithRollback(file, rollback);
          });
          for (const file of changes.changedFiles) {
            console.log(chalk.yellow(`  ✓ Overwritten: ${file.relativePath}`));
            updated++;
          }
        } else if (action === "create-new") {
          await runWithConcurrency(changes.changedFiles, async (file) => {
            const newPath = file.path + ".new";
            rollback.push({ kind: "created", filePath: newPath });
            await fs.promises.writeFile(newPath, file.newContent);
          });
          for (const file of changes.changedFiles) {
            console.log(chalk.blue(`  ✓ Created: ${file.relativePath}.new`));
            createdNew++;
          }
        } else {
          for (const file of changes.changedFiles) {
            console.log(chalk.gray(`  ○ Skipped: ${file.relativePath}`));
            skipped++;
          }
        }
      } else {
        const applyToAll: { action: ConflictAction | null } = { action: null };

        for (const file of changes.changedFiles) {
          const action = await promptConflictResolution(
            file,
            options,
            applyToAll,
          );

          if (action === "overwrite") {
            await overwriteWithRollback(file, rollback);
            console.log(chalk.yellow(`  ✓ Overwritten: ${file.relativePath}`));
            updated++;
          } else if (action === "create-new") {
            const newPath = file.path + ".new";
            rollback.push({ kind: "created", filePath: newPath });
            await fs.promises.writeFile(newPath, file.newContent);
            console.log(chalk.blue(`  ✓ Created: ${file.relativePath}.new`));
            createdNew++;
          } else {
            console.log(chalk.gray(`  ○ Skipped: ${file.relativePath}`));
            skipped++;
          }
        }
      }
    }
  } catch (err) {
    await rollbackBatch(rollback);
    throw err;
  }

  return { added, autoUpdated, updated, skipped, createdNew };
}

/**
 * Create a migration task directory (task.json + prd.md) when upgrading across
 * breaking releases with migration guides.
 */
export function createMigrationTaskIfNeeded(
  cwd: string,
  projectVersion: string,
  cliVersion: string,
  metadata: AggregatedMigrationMetadata,
): void {
  if (!metadata.breaking || metadata.migrationGuides.length === 0) {
    return;
  }

  const today = new Date();
  const monthDay = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const taskSlug = `migrate-to-${cliVersion}`;
  const taskDirName = `${monthDay}-${taskSlug}`;
  const tasksDir = path.join(cwd, DIR_NAMES.WORKFLOW, DIR_NAMES.TASKS);
  const taskDir = path.join(tasksDir, taskDirName);

  // Check if task already exists
  if (fs.existsSync(taskDir)) {
    return;
  }

  fs.mkdirSync(taskDir, { recursive: true });

  // Get current developer for assignee.
  // `.developer` is a key=value file (written by init_developer.py):
  //   name=<developer-name>
  //   initialized_at=<iso8601>
  // Reading it raw and .trim()-ing embeds the entire file contents
  // (including the `name=` prefix and the `initialized_at` line) into
  // the assignee field, producing bogus assignees like
  // "name=suyuan\ninitialized_at=2026-04-07T23:41:21.978312" that
  // later break session-start task rendering.
  const developerFile = path.join(cwd, DIR_NAMES.WORKFLOW, ".developer");
  let currentDeveloper = "unknown";
  if (fs.existsSync(developerFile)) {
    const raw = fs.readFileSync(developerFile, "utf-8");
    const nameMatch = raw.match(/^\s*name\s*=\s*(.+?)\s*$/m);
    if (nameMatch) {
      currentDeveloper = nameMatch[1];
    }
  }

  // Build task.json — canonical 24-field shape via shared factory.
  const taskTitle = `Migrate to v${cliVersion}`;
  const todayStr = today.toISOString().split("T")[0];
  const taskJson = emptyTaskJson({
    id: taskSlug,
    name: taskSlug,
    title: taskTitle,
    description: `Breaking change migration from v${projectVersion} to v${cliVersion}`,
    status: "planning",
    scope: "migration",
    priority: "P1",
    creator: "trellis-update",
    assignee: currentDeveloper,
    createdAt: todayStr,
  });

  // Write task.json
  const taskJsonPath = path.join(taskDir, "task.json");
  fs.writeFileSync(taskJsonPath, JSON.stringify(taskJson, null, 2));

  // Build PRD content
  let prdContent = `# Migration Task: Upgrade to v${cliVersion}\n\n`;
  prdContent += `**Created**: ${todayStr}\n`;
  prdContent += `**From Version**: ${projectVersion}\n`;
  prdContent += `**To Version**: ${cliVersion}\n`;
  prdContent += `**Assignee**: ${currentDeveloper}\n\n`;
  prdContent += `## Status\n\n- [ ] Review migration guide\n- [ ] Update custom files\n- [ ] Run \`trellis update --migrate\`\n- [ ] Test workflows\n\n`;

  for (const { version, guide, aiInstructions } of metadata.migrationGuides) {
    prdContent += `---\n\n## v${version} Migration Guide\n\n`;
    prdContent += guide;
    prdContent += "\n\n";

    if (aiInstructions) {
      prdContent += `### AI Assistant Instructions\n\n`;
      prdContent += `When helping with this migration:\n\n`;
      prdContent += aiInstructions;
      prdContent += "\n\n";
    }
  }

  // Write PRD
  const prdPath = path.join(taskDir, "prd.md");
  fs.writeFileSync(prdPath, prdContent);

  console.log("");
  console.log(chalk.bgCyan.black.bold(" 📋 MIGRATION TASK CREATED "));
  console.log(
    chalk.cyan(`A task has been created to help you complete the migration:`),
  );
  console.log(
    chalk.white(`   ${DIR_NAMES.WORKFLOW}/${DIR_NAMES.TASKS}/${taskDirName}/`),
  );
  console.log("");
  console.log(
    chalk.gray(
      "Use AI to help: Ask Claude/Cursor to read the task and fix your custom files.",
    ),
  );
}

export function printBreakingGateHardStop(
  projectVersion: string,
  cliVersion: string,
): void {
  console.log(
    chalk.bgRed.white.bold(" ✖ MIGRATION REQUIRED ") +
      chalk.red(
        ` Breaking changes between ${projectVersion} → ${cliVersion} require --migrate.`,
      ),
  );
  console.log("");
  console.log(chalk.yellow(`  Run: trellis update --migrate`));
  console.log("");
  console.log(
    chalk.gray(
      "  Without --migrate, renamed/relocated files from breaking releases aren't moved,\n" +
        "  leaving your project with stale paths alongside new templates.\n" +
        "  Use --dry-run to preview what --migrate will do.",
    ),
  );
}

export function printPreConfirmBreakingBanner(
  metadata: AggregatedMigrationMetadata,
  options: UpdateOptions,
  breakingBypass: boolean,
  skipPaths: string[],
  safeFileDeletes: SafeFileDeleteClassified[],
): void {
  if (!metadata.breaking) {
    return;
  }

  console.log(chalk.cyan("═".repeat(60)));
  console.log(
    chalk.bgRed.white.bold(" ⚠️  BREAKING CHANGES ") +
      chalk.red.bold(" Review the changes above carefully!"),
  );
  if (metadata.changelog.length > 0) {
    console.log("");
    console.log(chalk.white(metadata.changelog[0]));
  }
  if (metadata.recommendMigrate && !options.migrate) {
    console.log("");
    console.log(
      chalk.bgGreen.black.bold(" 💡 RECOMMENDED ") +
        chalk.green.bold(" Run with --migrate to complete the migration"),
    );
  }
  // Notice when update.skip is bypassed so user isn't surprised when
  // skipPaths-protected files get cleaned up during this breaking upgrade.
  if (breakingBypass && skipPaths.length > 0) {
    const willBypass = safeFileDeletes.filter(
      (c) =>
        c.action === "delete" &&
        skipPaths.some(
          (skip) =>
            c.item.from === skip ||
            c.item.from.startsWith(skip.endsWith("/") ? skip : skip + "/"),
        ),
    );
    if (willBypass.length > 0) {
      console.log("");
      console.log(
        chalk.bgYellow.black.bold(" ⚠ update.skip BYPASSED ") +
          chalk.yellow.bold(
            ` Breaking release — ${willBypass.length.toString()} file(s) under your update.skip paths will be cleaned up.`,
          ),
      );
      console.log(
        chalk.gray(
          "  Hash-verified: only files matching known Trellis templates are deleted. Your local customizations (hash mismatch) are still preserved.",
        ),
      );
    }
  }
  console.log(chalk.cyan("═".repeat(60)));
  console.log("");
}

export function printPostUpdateBreakingBanner(
  metadata: AggregatedMigrationMetadata,
  options: UpdateOptions,
): void {
  if (!metadata.breaking && metadata.changelog.length === 0) {
    return;
  }

  console.log("");
  console.log(chalk.cyan("═".repeat(60)));

  if (metadata.breaking) {
    console.log(
      chalk.bgRed.white.bold(" ⚠️  BREAKING CHANGES ") +
        chalk.red.bold(" This update contains breaking changes!"),
    );
    console.log("");
  }

  if (metadata.changelog.length > 0) {
    console.log(chalk.cyan.bold("📋 What's Changed:"));
    for (const entry of metadata.changelog) {
      console.log(chalk.white(`   ${entry}`));
    }
    console.log("");
  }

  if (metadata.recommendMigrate && !options.migrate) {
    console.log(
      chalk.bgGreen.black.bold(" 💡 RECOMMENDED ") +
        chalk.green.bold(" Run with --migrate to complete the migration"),
    );
    console.log(
      chalk.gray("   This will remove legacy files and apply all changes."),
    );
    console.log("");
  }

  console.log(chalk.cyan("═".repeat(60)));
}

/**
 * Print version header and check whether a downgrade is blocked.
 * Returns `false` when the caller should abort immediately.
 */
export function printVersionStatus(
  projectVersion: string,
  cliVersion: string,
  latestNpmVersion: string | null,
  cliVsProject: number,
  cliVsNpm: number,
  allowDowngrade: boolean,
): boolean {
  console.log(`Project version: ${chalk.white(projectVersion)}`);
  console.log(`CLI version:     ${chalk.white(cliVersion)}`);
  if (latestNpmVersion) {
    console.log(`Latest on npm:   ${chalk.white(latestNpmVersion)}`);
  } else {
    console.log(chalk.gray("Latest on npm:   (unable to fetch)"));
  }
  console.log("");

  if (cliVsNpm < 0 && latestNpmVersion) {
    console.log(
      chalk.yellow(
        `⚠️  Your CLI (${cliVersion}) is behind npm (${latestNpmVersion}).`,
      ),
    );
    console.log(chalk.yellow(`   Run: trellis upgrade\n`));
  }

  if (cliVsProject < 0) {
    console.log(
      chalk.red(
        `❌ Cannot update: CLI version (${cliVersion}) < project version (${projectVersion})`,
      ),
    );
    console.log(chalk.red(`   This would DOWNGRADE your project!\n`));

    if (!allowDowngrade) {
      console.log(chalk.gray("Solutions:"));
      console.log(chalk.gray(`  1. Update your CLI: trellis upgrade`));
      console.log(
        chalk.gray(`  2. Force downgrade: trellis update --allow-downgrade\n`),
      );
      return false;
    }

    console.log(
      chalk.yellow(
        "⚠️  --allow-downgrade flag set. Proceeding with downgrade...\n",
      ),
    );
  }

  return true;
}

/**
 * Persist updated template hashes for repaired, added, auto-updated, and
 * overwritten files (never for skipped or `.new` copies).
 */
export function commitUpdatedHashes(
  cwd: string,
  changes: ChangeAnalysis,
  unchangedFileHashRepairs: Map<string, string>,
): void {
  const filesToHash = new Map<string, string>(unchangedFileHashRepairs);
  for (const file of changes.newFiles) {
    filesToHash.set(file.relativePath, file.newContent);
  }
  for (const file of changes.autoUpdateFiles) {
    filesToHash.set(file.relativePath, file.newContent);
  }
  for (const file of changes.changedFiles) {
    const fullPath = path.join(cwd, file.relativePath);
    try {
      const content = fs.readFileSync(fullPath, "utf-8");
      if (content === file.newContent) {
        filesToHash.set(file.relativePath, file.newContent);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }
  const prunedUserDeleted = changes.userDeletedFiles.map(
    (file) => file.relativePath,
  );
  if (filesToHash.size > 0) {
    commitHashManifestChanges(cwd, filesToHash, prunedUserDeleted);
    return;
  }
  if (prunedUserDeleted.length === 0) {
    return;
  }
  const loaded = loadHashesChecked(cwd);
  if (loaded.status === "corrupt" || loaded.status === "unsupported_version") {
    throw new Error(`Refusing to update ${loaded.path}: ${loaded.message}`);
  }
  if (
    prunedUserDeleted.some(
      (relativePath) => loaded.hashes[toPosix(relativePath)] !== undefined,
    )
  ) {
    commitHashManifestChanges(cwd, filesToHash, prunedUserDeleted);
  }
}

export interface UpdateSummaryParams {
  cwd: string;
  projectVersion: string;
  cliVersion: string;
  isDowngrade: boolean;
  writes: TemplateWriteResult;
  safeDeleted: number;
  shadowedSkillsDeleted: number;
  shadowedLegacySkills: ShadowedLegacySkillClassified[];
  configSectionsAppended: number;
  backupDir: string | null;
  prunedBackups: string[];
  maxBackups: number;
}

export function printUpdateSummary(params: UpdateSummaryParams): void {
  const {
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
  } = params;

  console.log(chalk.cyan("\n--- Summary ---\n"));
  if (writes.added > 0) {
    console.log(`  Added: ${writes.added} file(s)`);
  }
  if (writes.autoUpdated > 0) {
    console.log(`  Auto-updated: ${writes.autoUpdated} file(s)`);
  }
  if (writes.updated > 0) {
    console.log(`  Updated: ${writes.updated} file(s)`);
  }
  if (writes.skipped > 0) {
    console.log(`  Skipped: ${writes.skipped} file(s)`);
  }
  if (writes.createdNew > 0) {
    console.log(`  Created .new copies: ${writes.createdNew} file(s)`);
  }
  if (safeDeleted > 0) {
    console.log(`  Cleaned up: ${safeDeleted} deprecated file(s)`);
  }
  if (shadowedSkillsDeleted > 0) {
    const cleanedRoots = [
      ...new Set(
        shadowedLegacySkills
          .filter((c) => c.action === "delete")
          .map((c) => `${c.legacyRoot}/`),
      ),
    ];
    console.log(
      `  Cleaned up: ${shadowedSkillsDeleted} legacy skill dir(s) (${cleanedRoots.join(", ")})`,
    );
  }
  if (configSectionsAppended > 0) {
    console.log(`  Config sections added: ${configSectionsAppended}`);
  }
  if (backupDir) {
    console.log(`  Backup: ${path.relative(cwd, backupDir)}/`);
  }
  if (prunedBackups.length > 0) {
    console.log(
      `  Pruned old backups: ${prunedBackups.length} (kept latest ${maxBackups})`,
    );
  }

  const actionWord = isDowngrade ? "Downgrade" : "Update";
  console.log(
    chalk.green(
      `\n✅ ${actionWord} complete! (${projectVersion} → ${cliVersion})`,
    ),
  );

  if (writes.createdNew > 0) {
    console.log(
      chalk.gray(
        "\nTip: Review .new files and merge changes manually if needed.",
      ),
    );
  }
}
