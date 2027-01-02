import fs from "node:fs";
import path from "node:path";

import { DIR_NAMES, FILE_NAMES } from "../../constants/paths.js";
import { VERSION, PACKAGE_NAME } from "../../constants/version.js";
import { ALL_MANAGED_DIRS } from "../../configurators/index.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { ensureDir, runWithConcurrency } from "../../utils/file-writer.js";

/**
 * Create a unique millisecond-precision timestamped backup directory path.
 */
function createBackupDirPath(cwd: string): string {
  const timestamp = new Date().toISOString().slice(0, 23).replace(/[:.]/g, "-");
  const base = path.join(cwd, DIR_NAMES.WORKFLOW, `.backup-${timestamp}`);
  if (!fs.existsSync(base)) {
    return base;
  }
  let suffix = 1;
  while (fs.existsSync(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

interface BackupEntry {
  srcPath: string;
  relativePath: string;
}

/**
 * Backup a single file to the backup directory, skipping duplicate mkdir calls.
 */
function backupFile(
  backupDir: string,
  entry: BackupEntry,
  createdDirs: Set<string>,
): void {
  const backupPath = path.join(backupDir, entry.relativePath);
  ensureDir(path.dirname(backupPath), createdDirs);
  fs.copyFileSync(
    entry.srcPath,
    backupPath,
    fs.constants.COPYFILE_FICLONE,
  );
}

/**
 * Collect all managed files eligible for snapshot backup.
 */
function collectBackupEntries(cwd: string): BackupEntry[] {
  const entries: BackupEntry[] = [];

  for (const dir of BACKUP_DIRS) {
    const dirPath = path.join(cwd, dir);
    const files = collectAllFiles(dirPath, cwd);
    for (const fullPath of files) {
      const relativePath = path.relative(cwd, fullPath);
      if (shouldExcludeFromBackup(relativePath)) continue;
      entries.push({ srcPath: fullPath, relativePath });
    }
  }

  for (const relativePath of BACKUP_FILES) {
    const fullPath = path.join(cwd, relativePath);
    if (shouldExcludeFromBackup(relativePath)) continue;
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    entries.push({ srcPath: fullPath, relativePath });
  }

  return entries;
}

/**
 * Directories to backup as complete snapshot (derived from platform registry)
 */
const BACKUP_DIRS = ALL_MANAGED_DIRS;

/** Root-level managed files to include in update backups. */
const BACKUP_FILES = [FILE_NAMES.AGENTS] as const;

/**
 * Patterns to exclude from backup (user data that shouldn't be backed up)
 */
const BACKUP_EXCLUDE_PATTERNS = [
  ".backup-", // Previous backups
  "/node_modules", // Installed dependencies; restore via package manager
  "/workspace/", // Developer workspace (user data)
  "/tasks/", // Task data (user data)
  "/spec/", // Spec files (user-customized content)
  "/backlog/", // Backlog data (user data)
  "/agent-traces/", // Agent traces (user data, legacy name)
  // Platform-native worktree dirs — these are full sub-repos the CLI
  // spawns for parallel sessions. Backing them up on every update would
  // snapshot the entire nested working tree. Confirmed conventions:
  //   Claude Code: .claude/worktrees/
  //   Cursor CLI:  .cursor/worktrees/
  //   Gemini CLI:  .gemini/worktrees/
  // Matches any platform using the same convention (future-proof).
  "/worktrees/",
  "/worktree/",
];

/**
 * Check if a path should be excluded from backup
 * @internal Exported for testing only
 */
export function shouldExcludeFromBackup(relativePath: string): boolean {
  // Normalize Windows backslashes to forward slashes so patterns like
  // "/worktrees/" / "/tasks/" match regardless of host OS. Without this,
  // Windows `path.relative` returns `.claude\worktrees\...` and none of
  // the slash-prefixed exclude patterns trigger — which causes
  // `collectAllFiles` to descend into platform worktrees (full nested
  // project copies) and explode the scan. Same normalization pattern
  // used by `isManagedPath` in configurators/index.ts.
  const normalized = relativePath.replace(/\\/g, "/");
  for (const pattern of BACKUP_EXCLUDE_PATTERNS) {
    if (normalized.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Create complete snapshot backup of all managed directories
 * Backs up all managed platform/workflow directories entirely
 * (excluding user data like workspace/, tasks/, backlog/)
 */
export function createFullBackup(cwd: string): string | null {
  const entries = collectBackupEntries(cwd);
  if (entries.length === 0) {
    return null;
  }
  const backupDir = createBackupDirPath(cwd);
  const createdDirs = new Set<string>();
  ensureDir(backupDir, createdDirs);

  for (const entry of entries) {
    backupFile(backupDir, entry, createdDirs);
  }

  return backupDir;
}

/**
 * Bounded-parallel async snapshot backup sharing {@link collectBackupEntries},
 * deduplicated parent `mkdir`, and APFS reflink (`COPYFILE_FICLONE`) copies.
 */
export async function createFullBackupAsync(
  cwd: string,
): Promise<string | null> {
  const entries = collectBackupEntries(cwd);
  if (entries.length === 0) {
    return null;
  }
  const backupDir = createBackupDirPath(cwd);
  const dirsToCreate = new Set<string>([backupDir]);
  const copyJobs = entries.map((entry) => {
    const destPath = path.join(backupDir, entry.relativePath);
    dirsToCreate.add(path.dirname(destPath));
    return { srcPath: entry.srcPath, destPath };
  });

  await runWithConcurrency([...dirsToCreate], async (dir) => {
    await fs.promises.mkdir(dir, { recursive: true });
  });
  await runWithConcurrency(copyJobs, async (job) => {
    await fs.promises.copyFile(
      job.srcPath,
      job.destPath,
      fs.constants.COPYFILE_FICLONE,
    );
  });

  return backupDir;
}

/**
 * Update version file
 */
export function updateVersionFile(cwd: string): void {
  const versionPath = path.join(cwd, DIR_NAMES.WORKFLOW, ".version");
  writeFileAtomic(versionPath, VERSION);
}

/**
 * Get current installed version
 */
export function getInstalledVersion(cwd: string): string {
  const versionPath = path.join(cwd, DIR_NAMES.WORKFLOW, ".version");
  if (fs.existsSync(versionPath)) {
    return fs.readFileSync(versionPath, "utf-8").trim();
  }
  return "unknown";
}

/**
 * Fetch latest version from npm registry
 */
export async function getLatestNpmVersion(): Promise<string | null> {
  try {
    const response = await fetch(
      `https://registry.npmjs.org/${PACKAGE_NAME}/latest`,
    );
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { version?: string };
    return data.version ?? null;
  } catch {
    return null;
  }
}

/**
 * Recursively collect all files in a directory
 */
export function collectAllFiles(
  dirPath: string,
  cwd = process.cwd(),
): string[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  if (rootStat.isFile()) {
    return [dirPath];
  }
  if (!rootStat.isDirectory()) {
    return [];
  }

  const files: string[] = [];
  const stack = [dirPath];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path.relative(cwd, fullPath);

      // Never follow symlinks / Windows directory junctions — a junction
      // pointing at an ancestor would loop the scan forever. Node's
      // `isSymbolicLink()` returns true for NTFS junctions since v12.
      if (entry.isSymbolicLink()) continue;

      if (entry.isDirectory()) {
        if (!shouldExcludeFromBackup(relativePath)) {
          stack.push(fullPath);
        }
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  return files;
}
