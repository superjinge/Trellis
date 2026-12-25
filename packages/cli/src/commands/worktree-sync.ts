import chalk from "chalk";
import {
  installWorktreeBootstrapHook,
  syncLinkedWorktreeCustomizations,
} from "../utils/worktree-bootstrap.js";

export interface WorktreeSyncCommandOptions {
  dryRun?: boolean;
}

export function worktreeSync(
  worktreePath?: string,
  options: WorktreeSyncCommandOptions = {},
): void {
  const cwd = process.cwd();
  const dryRun = options.dryRun === true;

  const hookRes = installWorktreeBootstrapHook(cwd, { dryRun });
  const syncRes = syncLinkedWorktreeCustomizations(cwd, {
    targetWorktree: worktreePath,
    dryRun,
  });

  if (syncRes.mainWorktree === null) {
    console.log(
      chalk.yellow("Not inside a non-bare Git repository — nothing to sync."),
    );
    return;
  }

  const prefix = dryRun ? chalk.gray("[Dry run] ") : "";
  if (hookRes.installed && hookRes.hookPath !== null) {
    console.log(
      `${prefix}${chalk.green("✓")} Worktree bootstrap hook ready: ${chalk.gray(hookRes.hookPath)}`,
    );
  }

  if (syncRes.syncedWorktrees.length === 0) {
    console.log(`${prefix}${chalk.gray("No linked git worktrees found.")}`);
    return;
  }

  if (syncRes.createdSymlinks.length === 0) {
    console.log(
      `${prefix}${chalk.green("✓")} Linked worktree(s) already in sync (${syncRes.syncedWorktrees.length} checked).`,
    );
    return;
  }

  console.log(
    `${prefix}${chalk.green("✓")} Synced ${syncRes.createdSymlinks.length} customization symlink(s) across ${syncRes.syncedWorktrees.length} linked worktree(s):`,
  );
  for (const link of syncRes.createdSymlinks) {
    console.log(`  ${chalk.cyan("+")} ${link}`);
  }
}
