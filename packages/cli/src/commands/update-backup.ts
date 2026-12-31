/**
 * Update backup retention configuration & pruning for `trellis update`.
 */

import fs from "node:fs";
import path from "node:path";

import { DIR_NAMES } from "../constants/paths.js";

/**
 * Default number of `.trellis/.backup-<timestamp>` snapshots retained after `trellis update`.
 */
export const DEFAULT_MAX_UPDATE_BACKUPS = 3;

export const BACKUP_DIR_NAME_PATTERN =
  /^\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}(?:-\d+)?)?$/;

/**
 * Load `update.max_backups` from `.trellis/config.yaml`.
 *
 * Returns `DEFAULT_MAX_UPDATE_BACKUPS` when unset or invalid. `0` disables
 * automatic backup pruning.
 *
 * @internal Exported for testing only
 */
export function loadUpdateMaxBackups(cwd: string): number {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) return DEFAULT_MAX_UPDATE_BACKUPS;

  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const lines = content.split("\n");
    let inUpdate = false;

    for (const line of lines) {
      const trimmed = line.trimEnd();
      if (/^update:\s*(?:#.*)?$/.test(trimmed)) {
        inUpdate = true;
        continue;
      }

      if (
        inUpdate &&
        trimmed !== "" &&
        !trimmed.startsWith(" ") &&
        !trimmed.startsWith("\t") &&
        !trimmed.startsWith("#")
      ) {
        inUpdate = false;
        continue;
      }

      if (!inUpdate) continue;

      const match = trimmed.match(/^\s+max_backups:\s*([^#]+?)\s*(?:#.*)?$/);
      if (match) {
        const raw = match[1].trim().replace(/^['"]|['"]$/g, "");
        if (/^\d+$/.test(raw)) {
          return Number.parseInt(raw, 10);
        }
        console.warn(
          `Warning: invalid update.max_backups value '${raw}' in ${configPath}; using default (${DEFAULT_MAX_UPDATE_BACKUPS})`,
        );
        return DEFAULT_MAX_UPDATE_BACKUPS;
      }
    }

    return DEFAULT_MAX_UPDATE_BACKUPS;
  } catch {
    return DEFAULT_MAX_UPDATE_BACKUPS;
  }
}

/**
 * Prune old `.trellis/.backup-<ISO-timestamp>` directories, retaining the newest `maxBackups`.
 *
 * Safety invariants:
 * - Only direct children of `.trellis/` matching the exact timestamped backup naming pattern
 *   created by `createBackupDirPath` are eligible (user dirs like `.backup-custom` are ignored).
 * - Symlinks are never followed or removed.
 * - `preserveBackupDir` (if provided) is always retained even on clock skew.
 * - `maxBackups <= 0` disables pruning completely.
 *
 * @internal Exported for testing only
 */
export function pruneOldBackups(
  cwd: string,
  maxBackups: number,
  preserveBackupDir?: string | null,
): string[] {
  if (maxBackups <= 0) return [];

  const workflowDir = path.join(cwd, DIR_NAMES.WORKFLOW);
  if (!fs.existsSync(workflowDir)) return [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workflowDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const backupNames = entries
    .filter(
      (entry) =>
        !entry.isSymbolicLink() &&
        entry.isDirectory() &&
        BACKUP_DIR_NAME_PATTERN.test(entry.name),
    )
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));

  if (backupNames.length <= maxBackups) return [];

  const preserveName = preserveBackupDir
    ? path.basename(preserveBackupDir)
    : null;
  const keep = new Set<string>();
  if (preserveName && backupNames.includes(preserveName)) {
    keep.add(preserveName);
  }
  for (const name of backupNames) {
    if (keep.size >= maxBackups) break;
    keep.add(name);
  }

  const pruned: string[] = [];
  for (const name of backupNames) {
    if (keep.has(name)) continue;
    const fullPath = path.join(workflowDir, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      fs.rmSync(fullPath, { recursive: true, force: true });
      pruned.push(path.join(DIR_NAMES.WORKFLOW, name));
    } catch {
      // Best-effort pruning; never fail a completed update over old backup cleanup.
    }
  }

  return pruned;
}
