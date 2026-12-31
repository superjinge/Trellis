import type { MigrationItem } from "../../types/migration.js";

export interface UpdateOptions {
  dryRun?: boolean;
  diff?: boolean;
  force?: boolean;
  skipAll?: boolean;
  createNew?: boolean;
  allowDowngrade?: boolean;
  migrate?: boolean;
}

export interface FileChange {
  path: string;
  relativePath: string;
  newContent: string;
  status: "new" | "unchanged" | "changed";
}

export interface ChangeAnalysis {
  newFiles: FileChange[];
  unchangedFiles: FileChange[];
  autoUpdateFiles: FileChange[]; // Template updated, user didn't modify
  changedFiles: FileChange[]; // User modified, needs confirmation
  userDeletedFiles: FileChange[]; // User deleted (hash exists but file missing)
  protectedPaths: string[];
}

export type ConflictAction = "overwrite" | "skip" | "create-new";

/** Classified safe-file-delete item with reason */
export interface SafeFileDeleteClassified {
  item: MigrationItem;
  action:
    | "delete"
    | "skip-missing"
    | "skip-modified"
    | "skip-protected"
    | "skip-update-skip";
}

export interface TemplateWriteResult {
  added: number;
  autoUpdated: number;
  updated: number;
  skipped: number;
  createdNew: number;
}

export interface AggregatedMigrationMetadata {
  changelog: string[];
  breaking: boolean;
  recommendMigrate: boolean;
  migrationGuides: {
    version: string;
    guide: string;
    aiInstructions?: string;
  }[];
}
