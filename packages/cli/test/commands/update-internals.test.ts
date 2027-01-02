/**
 * Tests for internal helper functions exported from update.ts
 *
 * These test cleanupEmptyDirs and sortMigrationsForExecution
 * to cover command-level behavior that was previously untested.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createFullBackup,
  createFullBackupAsync,
} from "../../src/commands/update/snapshot-backup.js";
import { applyTemplateWrites } from "../../src/commands/update/apply-and-reporting.js";
import { runWithConcurrency } from "../../src/utils/file-writer.js";

import {
  DEFAULT_MAX_UPDATE_BACKUPS,
  applyConfigSectionsAdded,
  cleanupEmptyDirs,
  collectPendingConfigSections,
  collectShadowedLegacySkills,
  deduplicateSymlinkAliasTemplates,
  executeShadowedLegacySkillDeletes,
  extractConfigSection,
  formatUnifiedDiff,
  loadUpdateMaxBackups,
  loadUpdateSkipPaths,
  preserveExistingConfigScalar,
  pruneOldBackups,
  pruneStaleAliasHashes,
  renameTracesToJournal,
  shouldExcludeFromBackup,
  sortMigrationsForExecution,
} from "../../src/commands/update.js";
import { computeHash, loadHashes, saveHashes } from "../../src/utils/template-hash.js";

// =============================================================================
// cleanupEmptyDirs
// =============================================================================

describe("cleanupEmptyDirs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cleanup-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes empty subdirectory under managed path", () => {
    // Create .claude/commands/ (empty)
    fs.mkdirSync(path.join(tmpDir, ".claude", "commands"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".claude/commands");
    expect(fs.existsSync(path.join(tmpDir, ".claude", "commands"))).toBe(false);
  });

  it("does not remove non-empty directory", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude", "commands"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "commands", "file.md"),
      "content",
    );
    cleanupEmptyDirs(tmpDir, ".claude/commands");
    expect(fs.existsSync(path.join(tmpDir, ".claude", "commands"))).toBe(true);
  });

  it("does not remove directories outside managed paths", () => {
    fs.mkdirSync(path.join(tmpDir, "src", "utils"), { recursive: true });
    cleanupEmptyDirs(tmpDir, "src/utils");
    // Should still exist because src/utils is not a managed path
    expect(fs.existsSync(path.join(tmpDir, "src", "utils"))).toBe(true);
  });

  it("[CR#1] does not delete managed root directories even if empty", () => {
    // This is the bug that CR#1 identified: .claude itself should never be deleted
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".claude");
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
  });

  it("[CR#1] does not delete .trellis root even if empty", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".trellis");
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
  });

  it("recursively cleans parent directories but stops at root", () => {
    // Create .trellis/scripts/multi_agent/ (all empty)
    fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts", "multi_agent"), {
      recursive: true,
    });
    cleanupEmptyDirs(tmpDir, ".trellis/scripts/multi_agent");

    // multi_agent and scripts should be removed (both empty)
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", "scripts", "multi_agent")),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".trellis", "scripts"))).toBe(false);
    // .trellis root must survive
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
  });

  it("handles non-existent directory gracefully", () => {
    // Should not throw
    expect(() => cleanupEmptyDirs(tmpDir, ".claude/nonexistent")).not.toThrow();
  });

  it("rejects traversal and dot segments before managed cleanup", () => {
    const userDir = path.join(tmpDir, "user-empty-dir");
    fs.mkdirSync(userDir);

    cleanupEmptyDirs(tmpDir, ".trellis/../user-empty-dir");
    cleanupEmptyDirs(tmpDir, ".trellis/./../user-empty-dir");

    expect(fs.existsSync(userDir)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a managed parent symlink outside the project",
    () => {
      const external = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-cleanup-external-"),
      );
      const externalEmpty = path.join(external, "empty");
      fs.mkdirSync(externalEmpty);
      fs.mkdirSync(path.join(tmpDir, ".trellis"));
      fs.symlinkSync(external, path.join(tmpDir, ".trellis", "linked"), "dir");

      try {
        cleanupEmptyDirs(tmpDir, ".trellis/linked/empty");
        expect(fs.existsSync(externalEmpty)).toBe(true);
      } finally {
        fs.rmSync(external, { recursive: true, force: true });
      }
    },
  );
});

// =============================================================================
// loadUpdateSkipPaths — YAML quote handling
// =============================================================================

describe("loadUpdateSkipPaths", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-skip-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("strips double quotes from skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      'update:\n  skip:\n    - ".claude/commands/"\n',
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("strips single quotes from skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  skip:\n    - '.claude/commands/'\n",
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("handles unquoted skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  skip:\n    - .claude/commands/\n",
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("returns empty array when no config exists", () => {
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([]);
  });
});

// =============================================================================
// sortMigrationsForExecution
// =============================================================================

describe("sortMigrationsForExecution", () => {
  it("returns empty array for empty input", () => {
    expect(sortMigrationsForExecution([])).toEqual([]);
  });

  it("puts rename-dir before rename and delete", () => {
    const items = [
      { type: "rename" as const, from: ".claude/a.md", to: ".claude/b.md" },
      { type: "rename-dir" as const, from: ".trellis/old", to: ".trellis/new" },
      { type: "delete" as const, from: ".claude/c.md" },
    ];
    const sorted = sortMigrationsForExecution(items);
    expect(sorted[0].type).toBe("rename-dir");
  });

  it("sorts rename-dir by path depth (deeper first)", () => {
    const items = [
      { type: "rename-dir" as const, from: ".trellis/a", to: ".trellis/x" },
      {
        type: "rename-dir" as const,
        from: ".trellis/a/b/c",
        to: ".trellis/x/y/z",
      },
      { type: "rename-dir" as const, from: ".trellis/a/b", to: ".trellis/x/y" },
    ];
    const sorted = sortMigrationsForExecution(items);
    expect(sorted[0].from).toBe(".trellis/a/b/c"); // depth 4
    expect(sorted[1].from).toBe(".trellis/a/b"); // depth 3
    expect(sorted[2].from).toBe(".trellis/a"); // depth 2
  });

  it("preserves relative order of rename and delete items", () => {
    const items = [
      { type: "rename" as const, from: ".claude/a.md", to: ".claude/b.md" },
      { type: "delete" as const, from: ".claude/c.md" },
      { type: "rename" as const, from: ".claude/d.md", to: ".claude/e.md" },
    ];
    const sorted = sortMigrationsForExecution(items);
    // No rename-dir items, so original order is preserved
    expect(sorted[0].from).toBe(".claude/a.md");
    expect(sorted[1].from).toBe(".claude/c.md");
    expect(sorted[2].from).toBe(".claude/d.md");
  });

  it("does not mutate original array", () => {
    const items = [
      { type: "rename" as const, from: "a", to: "b" },
      { type: "rename-dir" as const, from: "c", to: "d" },
    ];
    const original = [...items];
    sortMigrationsForExecution(items);
    expect(items).toEqual(original);
  });
});

// =============================================================================
// shouldExcludeFromBackup — worktrees + user data must not end up in backups
// =============================================================================

describe("shouldExcludeFromBackup", () => {
  // Platform-native worktree dirs host nested sub-repos spawned by the CLI.
  // Snapshotting them on every update would duplicate gigabytes; they must
  // be excluded regardless of which platform put them there.
  it.each([
    ".claude/worktrees/feature-x/src/main.ts",
    ".cursor/worktrees/bugfix-1/README.md",
    ".gemini/worktrees/exp/file.txt",
    ".factory/worktrees/any/file.md",
  ])("excludes %s (worktrees convention)", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it("excludes singular /worktree/ variant", () => {
    expect(shouldExcludeFromBackup(".opencode/worktree/branch/file.ts")).toBe(
      true,
    );
  });

  it.each([
    ".opencode/node_modules/@opencode-ai/sdk/package.json",
    ".trellis/.backup-2026-04-22T10-24-27/.opencode/node_modules/zod/index.js",
  ])("excludes dependency tree %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it.each([
    ".trellis/workspace/developer/journal-1.md",
    ".trellis/tasks/04-17-foo/prd.md",
    ".trellis/spec/cli/backend/index.md",
    ".trellis/backlog/idea.md",
    ".trellis/agent-traces/trace.jsonl",
  ])("excludes user data %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it("excludes previous backups", () => {
    expect(
      shouldExcludeFromBackup(".trellis/.backup-2026-04-20T01-00-00/x"),
    ).toBe(true);
  });

  it.each([
    ".claude/commands/trellis/continue.md",
    ".claude/skills/trellis-check/SKILL.md",
    ".trellis/workflow.md",
    ".trellis/scripts/get_context.py",
    ".agents/skills/trellis-check/SKILL.md",
  ])("includes managed file %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(false);
  });

  it("does not treat 'worktrees' as a substring match outside path segments", () => {
    // Files that happen to have "worktree" in their name but aren't inside a
    // worktree dir should still be backed up.
    expect(shouldExcludeFromBackup(".claude/worktree-notes.md")).toBe(false);
  });

  // Windows `path.relative` returns backslash paths. The slash-prefixed
  // exclude patterns (/worktrees/, /tasks/, /spec/, ...) must still match
  // after normalization, otherwise Trellis's native worktree protection
  // silently fails on Windows and `collectAllFiles` descends into nested
  // full project copies (observed in the field: stack-overflow crash on
  // `trellis update --migrate`, late April 2026).
  it.each([
    ".claude\\worktrees\\feat-x\\src\\main.ts",
    ".trellis\\tasks\\04-17-foo\\prd.md",
    ".trellis\\workspace\\dev\\journal-1.md",
    ".opencode\\node_modules\\zod\\index.js",
  ])("excludes Windows-style backslash path %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });
});

// =============================================================================
// renameTracesToJournal — 0.2.0 traces→journal migration (data-safety)
// =============================================================================

describe("renameTracesToJournal", () => {
  let tmpDir: string;
  let ws: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-traces-"));
    ws = path.join(tmpDir, "workspace");
    fs.mkdirSync(path.join(ws, "alice"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("renames traces-N.md to journal-N.md when no target exists", () => {
    const dev = path.join(ws, "alice");
    fs.writeFileSync(path.join(dev, "traces-1.md"), "trace one");

    const { renamed, skipped } = renameTracesToJournal(ws);

    expect(renamed).toBe(1);
    expect(skipped).toEqual([]);
    expect(fs.existsSync(path.join(dev, "traces-1.md"))).toBe(false);
    expect(fs.readFileSync(path.join(dev, "journal-1.md"), "utf-8")).toBe(
      "trace one",
    );
  });

  it("never overwrites an existing journal target; keeps both and reports it", () => {
    const dev = path.join(ws, "alice");
    fs.writeFileSync(path.join(dev, "traces-1.md"), "old trace");
    // A newer session already created journal-1.md with real history.
    fs.writeFileSync(path.join(dev, "journal-1.md"), "REAL SESSION HISTORY");

    const { renamed, skipped } = renameTracesToJournal(ws);

    expect(renamed).toBe(0);
    expect(skipped).toEqual([path.join(dev, "traces-1.md")]);
    // Existing journal is untouched...
    expect(fs.readFileSync(path.join(dev, "journal-1.md"), "utf-8")).toBe(
      "REAL SESSION HISTORY",
    );
    // ...and the traces file is preserved, not destroyed.
    expect(fs.readFileSync(path.join(dev, "traces-1.md"), "utf-8")).toBe(
      "old trace",
    );
  });

  it("returns zero counts when the workspace dir does not exist", () => {
    expect(renameTracesToJournal(path.join(tmpDir, "nope"))).toEqual({
      renamed: 0,
      skipped: [],
    });
  });
});

// =============================================================================
// rename-dir ownership gate — 🔴-4: never auto-move a user-owned directory
// =============================================================================

import {
  classifyMigrations,
  dirHasManifestEntries,
} from "../../src/commands/update.js";
import type { MigrationItem } from "../../src/types/migration.js";

describe("dirHasManifestEntries", () => {
  it("is true when the manifest tracks a file under the dir", () => {
    expect(
      dirHasManifestEntries(".windsurf/workflows", {
        ".windsurf/workflows/a.md": "hash",
      }),
    ).toBe(true);
  });

  it("is true on an exact key match", () => {
    expect(dirHasManifestEntries("AGENTS.md", { "AGENTS.md": "h" })).toBe(true);
  });

  it("is false when nothing under the dir is tracked", () => {
    expect(
      dirHasManifestEntries(".windsurf/workflows", {
        ".claude/settings.json": "h",
      }),
    ).toBe(false);
  });

  it("does not match a sibling dir that shares a prefix string", () => {
    // ".devin" must not match ".devinX/..."
    expect(dirHasManifestEntries(".devin", { ".devinX/a.md": "h" })).toBe(
      false,
    );
  });
});

describe("classifyMigrations rename-dir ownership gate", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-renamedir-"));
    // A user-owned .windsurf/workflows that Trellis never created.
    fs.mkdirSync(path.join(tmpDir, ".windsurf", "workflows"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".windsurf", "workflows", "user.md"),
      "user workflow",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const migration: MigrationItem[] = [
    { type: "rename-dir", from: ".windsurf/workflows", to: ".devin/workflows" },
  ];

  it("skips (never auto-moves) an unowned source dir when the target is absent", () => {
    const result = classifyMigrations(migration, tmpDir, {}, new Map());
    expect(result.auto).toHaveLength(0);
    expect(result.skip).toHaveLength(1);
    expect(result.skip[0].from).toBe(".windsurf/workflows");
  });

  it("auto-migrates when Trellis owns the source dir (manifest has entries)", () => {
    const hashes = { ".windsurf/workflows/user.md": "some-hash" };
    const result = classifyMigrations(migration, tmpDir, hashes, new Map());
    expect(result.skip).toHaveLength(0);
    expect(result.auto).toHaveLength(1);
    expect(result.auto[0].to).toBe(".devin/workflows");
  });
});

// =============================================================================
// Update backup retention: loadUpdateMaxBackups & pruneOldBackups
// =============================================================================

describe("loadUpdateMaxBackups", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-max-backups-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns default when config.yaml is absent or omits update.max_backups", () => {
    expect(loadUpdateMaxBackups(tmpDir)).toBe(DEFAULT_MAX_UPDATE_BACKUPS);

    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "max_journal_lines: 2000\n",
    );
    expect(loadUpdateMaxBackups(tmpDir)).toBe(DEFAULT_MAX_UPDATE_BACKUPS);
  });

  it("parses update.max_backups alongside update.skip and inline comments", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      [
        "update:",
        "  skip:",
        "    - .trellis/workflow.md",
        "  max_backups: 5 # keep last 5",
      ].join("\n"),
    );
    expect(loadUpdateMaxBackups(tmpDir)).toBe(5);
  });

  it("allows 0 to disable backup pruning", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  max_backups: 0\n",
    );
    expect(loadUpdateMaxBackups(tmpDir)).toBe(0);
  });

  it("falls back to default on invalid negative or non-numeric values", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  max_backups: -2\n",
    );
    expect(loadUpdateMaxBackups(tmpDir)).toBe(DEFAULT_MAX_UPDATE_BACKUPS);

    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  max_backups: abc\n",
    );
    expect(loadUpdateMaxBackups(tmpDir)).toBe(DEFAULT_MAX_UPDATE_BACKUPS);
  });
});

describe("pruneOldBackups", () => {
  let tmpDir: string;
  let trellisDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-prune-backups-"));
    trellisDir = path.join(tmpDir, ".trellis");
    fs.mkdirSync(trellisDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prunes oldest timestamped backups and keeps the newest maxBackups", () => {
    const names = [
      ".backup-2026-07-01T01-00-00",
      ".backup-2026-08-01T01-00-00",
      ".backup-2026-09-01T01-00-00",
      ".backup-2026-10-01T01-00-00",
      ".backup-2026-11-01T01-00-00",
    ];
    for (const name of names) {
      fs.mkdirSync(path.join(trellisDir, name), { recursive: true });
      fs.writeFileSync(path.join(trellisDir, name, "marker.txt"), name);
    }

    const pruned = pruneOldBackups(
      tmpDir,
      2,
      path.join(trellisDir, ".backup-2026-11-01T01-00-00"),
    );

    expect(pruned).toHaveLength(3);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-11-01T01-00-00")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-10-01T01-00-00")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-09-01T01-00-00")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-08-01T01-00-00")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-07-01T01-00-00")),
    ).toBe(false);
  });

  it("always preserves preserveBackupDir even if its timestamp sorts older", () => {
    const names = [
      ".backup-2026-07-01T01-00-00",
      ".backup-2026-10-01T01-00-00",
      ".backup-2026-11-01T01-00-00",
    ];
    for (const name of names) {
      fs.mkdirSync(path.join(trellisDir, name), { recursive: true });
    }

    const pruned = pruneOldBackups(
      tmpDir,
      2,
      path.join(trellisDir, ".backup-2026-07-01T01-00-00"),
    );

    expect(pruned).toHaveLength(1);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-07-01T01-00-00")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-11-01T01-00-00")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-10-01T01-00-00")),
    ).toBe(false);
  });

  it("disables pruning when maxBackups is 0", () => {
    for (const name of [
      ".backup-2026-07-01T01-00-00",
      ".backup-2026-08-01T01-00-00",
    ]) {
      fs.mkdirSync(path.join(trellisDir, name), { recursive: true });
    }

    expect(pruneOldBackups(tmpDir, 0)).toEqual([]);
    expect(
      fs.existsSync(path.join(trellisDir, ".backup-2026-07-01T01-00-00")),
    ).toBe(true);
  });

  it("never deletes non-timestamped user backup dirs or symlinks", () => {
    const userDir = path.join(trellisDir, ".backup-custom-keep");
    fs.mkdirSync(userDir, { recursive: true });
    const tsOld = path.join(trellisDir, ".backup-2026-07-01T01-00-00");
    const tsNew = path.join(trellisDir, ".backup-2026-11-01T01-00-00");
    fs.mkdirSync(tsOld, { recursive: true });
    fs.mkdirSync(tsNew, { recursive: true });

    const external = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-backup-symlink-target-"),
    );
    const symlinkBackup = path.join(trellisDir, ".backup-2026-06-01T01-00-00");
    if (process.platform !== "win32") {
      fs.symlinkSync(external, symlinkBackup, "dir");
    }

    try {
      pruneOldBackups(tmpDir, 1, tsNew);
      expect(fs.existsSync(userDir)).toBe(true);
      expect(fs.existsSync(tsNew)).toBe(true);
      expect(fs.existsSync(tsOld)).toBe(false);
      if (process.platform !== "win32") {
        expect(fs.existsSync(external)).toBe(true);
        expect(fs.lstatSync(symlinkBackup).isSymbolicLink()).toBe(true);
      }
    } finally {
      fs.rmSync(external, { recursive: true, force: true });
    }
  });

  it("creates distinct backup dirs within the same millisecond and prunes ms/suffix dirs", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-31T08:30:00.123Z"));
    try {
      fs.writeFileSync(path.join(trellisDir, "config.yaml"), "v: 1\n");
      const first = createFullBackup(tmpDir);
      const second = createFullBackup(tmpDir);
      const third = createFullBackup(tmpDir);

      expect(first).not.toBeNull();
      expect(second).not.toBeNull();
      expect(third).not.toBeNull();
      if (!first || !second || !third) {
        throw new Error("Expected all three backups to be created");
      }
      expect(path.basename(first)).toBe(".backup-2026-12-31T08-30-00-123");
      expect(path.basename(second)).toBe(".backup-2026-12-31T08-30-00-123-1");
      expect(path.basename(third)).toBe(".backup-2026-12-31T08-30-00-123-2");

      const legacyOld = path.join(trellisDir, ".backup-2026-12-30T08-30-00");
      fs.mkdirSync(legacyOld, { recursive: true });

      const pruned = pruneOldBackups(tmpDir, 2, third);
      expect(pruned).toHaveLength(2);
      expect(fs.existsSync(third)).toBe(true);
      expect(fs.existsSync(second)).toBe(true);
      expect(fs.existsSync(first)).toBe(false);
      expect(fs.existsSync(legacyOld)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

// =============================================================================
// Unified diff generator: formatUnifiedDiff
// =============================================================================

describe("formatUnifiedDiff", () => {
  it("returns empty string for identical content (ignoring CRLF vs LF)", () => {
    expect(formatUnifiedDiff("a.md", "line1\nline2", "line1\r\nline2")).toBe("");
  });

  it("produces standard unified diff hunks with context lines", () => {
    const oldText = ["a", "b", "c", "old-line", "d", "e", "f"].join("\n");
    const newText = ["a", "b", "c", "new-line", "added", "d", "e", "f"].join(
      "\n",
    );
    const diff = formatUnifiedDiff(".trellis/config.yaml", oldText, newText, {
      contextLines: 2,
    });
    expect(diff).toContain("--- .trellis/config.yaml (current)");
    expect(diff).toContain("+++ .trellis/config.yaml (new template)");
    expect(diff).toContain("@@ -2,5 +2,6 @@");
    expect(diff).toContain("-old-line");
    expect(diff).toContain("+new-line");
    expect(diff).toContain("+added");
  });

  it("truncates long diffs cleanly when exceeding maxDiffLines", () => {
    const oldText = Array.from({ length: 40 }, (_, i) => `old-${i}`).join("\n");
    const newText = Array.from({ length: 40 }, (_, i) => `new-${i}`).join("\n");
    const diff = formatUnifiedDiff("big.md", oldText, newText, {
      maxDiffLines: 15,
    });
    expect(diff).toContain("more diff line(s) truncated");
    expect(diff.split("\n").length).toBe(16);
  });
});

// =============================================================================
// Shadowed legacy skills cleanup (.agent/skills/trellis-*, .pi/skills/trellis-*)
// =============================================================================

describe("collectShadowedLegacySkills & executeShadowedLegacySkillDeletes", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-legacy-agy-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".agents", "skills"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("deletes unmodified legacy trellis-* dirs while preserving custom skills and modified dirs", () => {
    const templates = new Map<string, string>([
      [".agents/skills/trellis-update-spec/SKILL.md", "# new update-spec\n"],
      [".agents/skills/trellis-check/SKILL.md", "# new check\n"],
      [".agents/skills/trellis-meta/SKILL.md", "# new meta\n"],
      [".agents/skills/trellis-meta/references/overview.md", "# overview\n"],
    ]);

    // 1. Tracked unmodified legacy skill -> should delete
    const oldUpdateSpec = "# old update-spec\n";
    fs.mkdirSync(path.join(tmpDir, ".agent/skills/trellis-update-spec"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-update-spec/SKILL.md"),
      oldUpdateSpec,
    );

    // 2. Tracked user-modified legacy skill -> should skip-modified
    fs.mkdirSync(path.join(tmpDir, ".agent/skills/trellis-check"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-check/SKILL.md"),
      "# user customized check\n",
    );

    // 3. Untracked legacy bundled skill matching canonical layout -> should delete
    fs.mkdirSync(path.join(tmpDir, ".agent/skills/trellis-meta/references"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-meta/SKILL.md"),
      "# old meta\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-meta/references/overview.md"),
      "# old overview\n",
    );

    // 4. User custom skill under .agent/skills/ -> must never be touched
    fs.mkdirSync(path.join(tmpDir, ".agent/skills/report-tpl"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/report-tpl/SKILL.md"),
      "# custom report skill\n",
    );

    const hashes: Record<string, string> = {
      ".agent/skills/trellis-update-spec/SKILL.md": computeHash(oldUpdateSpec),
      ".agent/skills/trellis-check/SKILL.md": computeHash("# pristine check\n"),
      ".agents/skills/trellis-update-spec/SKILL.md": computeHash(
        "# new update-spec\n",
      ),
    };
    saveHashes(tmpDir, hashes);

    const classified = collectShadowedLegacySkills(
      tmpDir,
      templates,
      hashes,
      [],
    );

    const byName = Object.fromEntries(
      classified.map((c) => [c.skillName, c.action]),
    );
    expect(byName).toEqual({
      "trellis-update-spec": "delete",
      "trellis-check": "skip-modified",
      "trellis-meta": "delete",
    });

    const deletedCount = executeShadowedLegacySkillDeletes(classified, tmpDir);
    expect(deletedCount).toBe(2);

    expect(
      fs.existsSync(path.join(tmpDir, ".agent/skills/trellis-update-spec")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(tmpDir, ".agent/skills/trellis-meta")),
    ).toBe(false);
    // Modified legacy skill and user custom skill remain intact
    expect(
      fs.existsSync(path.join(tmpDir, ".agent/skills/trellis-check/SKILL.md")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".agent/skills/report-tpl/SKILL.md")),
    ).toBe(true);

    // Stale hashes for deleted dirs are pruned; unrelated hashes preserved
    const remainingHashes = loadHashes(tmpDir);
    expect(
      remainingHashes[".agent/skills/trellis-update-spec/SKILL.md"],
    ).toBeUndefined();
    expect(
      remainingHashes[".agent/skills/trellis-check/SKILL.md"],
    ).toBeDefined();
    expect(
      remainingHashes[".agents/skills/trellis-update-spec/SKILL.md"],
    ).toBeDefined();
  });

  it("skips when extra unknown files exist, when update.skip matches, or when .agent/skills is symlinked", () => {
    const templates = new Map<string, string>([
      [".agents/skills/trellis-meta/SKILL.md", "# new meta\n"],
      [".agents/skills/trellis-update-spec/SKILL.md", "# new update-spec\n"],
    ]);

    fs.mkdirSync(path.join(tmpDir, ".agent/skills/trellis-meta"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-meta/SKILL.md"),
      "# old meta\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-meta/custom-notes.md"),
      "# keep me\n",
    );

    fs.mkdirSync(path.join(tmpDir, ".agent/skills/trellis-update-spec"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".agent/skills/trellis-update-spec/SKILL.md"),
      "# old update-spec\n",
    );

    const classified = collectShadowedLegacySkills(
      tmpDir,
      templates,
      {},
      [".agent/skills/trellis-update-spec"],
    );
    expect(
      Object.fromEntries(classified.map((c) => [c.skillName, c.action])),
    ).toEqual({
      "trellis-meta": "skip-modified",
      "trellis-update-spec": "skip-update-skip",
    });

    if (process.platform !== "win32") {
      const symDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-legacy-agy-sym-"),
      );
      try {
        fs.mkdirSync(path.join(symDir, ".agents/skills/trellis-meta"), {
          recursive: true,
        });
        fs.mkdirSync(path.join(symDir, ".agent"), { recursive: true });
        fs.symlinkSync(
          path.join(symDir, ".agents/skills"),
          path.join(symDir, ".agent/skills"),
          "dir",
        );
        expect(
          collectShadowedLegacySkills(symDir, templates, {}, []),
        ).toEqual([]);
      } finally {
        fs.rmSync(symDir, { recursive: true, force: true });
      }
    }
  });

  it("cleans unmodified legacy .pi/skills/trellis-* dirs, prunes hashes, removes empty parent, and respects safety guards", () => {
    const templates = new Map<string, string>([
      [".agents/skills/trellis-before-dev/SKILL.md", "# new before-dev\n"],
      [".agents/skills/trellis-check/SKILL.md", "# new check\n"],
      [".agents/skills/trellis-meta/SKILL.md", "# new meta\n"],
      [".agents/skills/trellis-meta/references/overview.md", "# overview\n"],
      [".agents/skills/trellis-update-spec/SKILL.md", "# new update-spec\n"],
    ]);

    // 1. Tracked unmodified legacy Pi skill -> delete
    const oldBeforeDev = "# old before-dev\n";
    fs.mkdirSync(path.join(tmpDir, ".pi/skills/trellis-before-dev"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-before-dev/SKILL.md"),
      oldBeforeDev,
    );

    // 2. Untracked legacy bundled copy matching canonical layout -> delete
    fs.mkdirSync(path.join(tmpDir, ".pi/skills/trellis-meta/references"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-meta/SKILL.md"),
      "# old meta\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-meta/references/overview.md"),
      "# old overview\n",
    );

    // 3. Modified tracked Pi skill -> skip-modified
    fs.mkdirSync(path.join(tmpDir, ".pi/skills/trellis-check"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-check/SKILL.md"),
      "# user customized check\n",
    );

    // 4. Extra unknown file in legacy Pi skill -> skip-modified
    fs.mkdirSync(path.join(tmpDir, ".pi/skills/trellis-update-spec"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-update-spec/SKILL.md"),
      "# old update-spec\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/trellis-update-spec/custom.md"),
      "# keep me\n",
    );

    // 5. Custom non-trellis skill under .pi/skills/ -> never touched
    fs.mkdirSync(path.join(tmpDir, ".pi/skills/my-custom"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".pi/skills/my-custom/SKILL.md"),
      "# custom skill\n",
    );

    const hashes: Record<string, string> = {
      ".pi/skills/trellis-before-dev/SKILL.md": computeHash(oldBeforeDev),
      ".pi/skills/trellis-check/SKILL.md": computeHash("# pristine check\n"),
      ".agents/skills/trellis-before-dev/SKILL.md": computeHash(
        "# new before-dev\n",
      ),
    };
    saveHashes(tmpDir, hashes);

    const classified = collectShadowedLegacySkills(
      tmpDir,
      templates,
      hashes,
      [],
    );
    expect(
      Object.fromEntries(classified.map((c) => [c.skillName, c.action])),
    ).toEqual({
      "trellis-before-dev": "delete",
      "trellis-check": "skip-modified",
      "trellis-meta": "delete",
      "trellis-update-spec": "skip-modified",
    });
    expect(classified.every((c) => c.legacyRoot === ".pi/skills")).toBe(true);

    const deletedCount = executeShadowedLegacySkillDeletes(classified, tmpDir);
    expect(deletedCount).toBe(2);
    expect(
      fs.existsSync(path.join(tmpDir, ".pi/skills/trellis-before-dev")),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".pi/skills/trellis-meta"))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(tmpDir, ".pi/skills/trellis-check/SKILL.md")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".pi/skills/trellis-update-spec/custom.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".pi/skills/my-custom/SKILL.md")),
    ).toBe(true);

    const remainingHashes = loadHashes(tmpDir);
    expect(
      remainingHashes[".pi/skills/trellis-before-dev/SKILL.md"],
    ).toBeUndefined();
    expect(remainingHashes[".pi/skills/trellis-check/SKILL.md"]).toBeDefined();
    expect(
      remainingHashes[".agents/skills/trellis-before-dev/SKILL.md"],
    ).toBeDefined();

    // Respect update.skip on .pi/skills/
    const skippedTmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-legacy-pi-skip-"),
    );
    try {
      fs.mkdirSync(path.join(skippedTmp, ".pi/skills/trellis-meta"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(skippedTmp, ".pi/skills/trellis-meta/SKILL.md"),
        "# old meta\n",
      );
      fs.mkdirSync(path.join(skippedTmp, ".agents/skills"), {
        recursive: true,
      });
      const skipRes = collectShadowedLegacySkills(
        skippedTmp,
        new Map([
          [".agents/skills/trellis-meta/SKILL.md", "# new meta\n"],
        ]),
        {},
        [".pi/skills/trellis-meta"],
      );
      expect(skipRes).toEqual([
        {
          legacyRoot: ".pi/skills",
          skillName: "trellis-meta",
          relativeDir: ".pi/skills/trellis-meta",
          action: "skip-update-skip",
        },
      ]);
    } finally {
      fs.rmSync(skippedTmp, { recursive: true, force: true });
    }

    // Empty .pi/skills/ parent directory is removed once its last legacy skill is deleted
    const emptyTmp = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-legacy-pi-empty-"),
    );
    try {
      fs.mkdirSync(path.join(emptyTmp, ".trellis"), { recursive: true });
      fs.mkdirSync(path.join(emptyTmp, ".agents/skills"), { recursive: true });
      fs.mkdirSync(path.join(emptyTmp, ".pi/skills/trellis-before-dev"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(emptyTmp, ".pi/skills/trellis-before-dev/SKILL.md"),
        oldBeforeDev,
      );
      const emptyClassified = collectShadowedLegacySkills(
        emptyTmp,
        new Map([
          [".agents/skills/trellis-before-dev/SKILL.md", "# new before-dev\n"],
        ]),
        {},
        [],
      );
      expect(executeShadowedLegacySkillDeletes(emptyClassified, emptyTmp)).toBe(
        1,
      );
      expect(fs.existsSync(path.join(emptyTmp, ".pi/skills"))).toBe(false);
    } finally {
      fs.rmSync(emptyTmp, { recursive: true, force: true });
    }

    // Symlinked .pi/skills/ is ignored
    if (process.platform !== "win32") {
      const symDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-legacy-pi-sym-"),
      );
      try {
        fs.mkdirSync(path.join(symDir, ".agents/skills/trellis-meta"), {
          recursive: true,
        });
        fs.mkdirSync(path.join(symDir, ".pi"), { recursive: true });
        fs.symlinkSync(
          path.join(symDir, ".agents/skills"),
          path.join(symDir, ".pi/skills"),
          "dir",
        );
        expect(
          collectShadowedLegacySkills(symDir, templates, {}, []),
        ).toEqual([]);
      } finally {
        fs.rmSync(symDir, { recursive: true, force: true });
      }
    }
  });

  it("extracts and appends Spec Injection (Soft Cap) config section idempotently", () => {
    const configTemplatePath = path.resolve(
      import.meta.dirname,
      "../../src/templates/trellis/config.yaml",
    );
    const configTemplate = fs.readFileSync(configTemplatePath, "utf-8");

    const extracted = extractConfigSection(
      configTemplate,
      "Spec Injection (Soft Cap)",
    );
    expect(extracted).not.toBeNull();
    expect(extracted).toContain("spec_injection:");
    expect(extracted).toContain("max_spec_chars: 9400");

    const userConfigPath = path.join(tmpDir, ".trellis", "config.yaml");
    fs.writeFileSync(userConfigPath, "max_journal_lines: 2000\n");

    const templates = new Map<string, string>([
      [".trellis/config.yaml", configTemplate],
    ]);
    const entries = [
      {
        file: ".trellis/config.yaml",
        sentinel: "max_spec_chars:",
        sectionHeading: "Spec Injection (Soft Cap)",
      },
    ];

    expect(
      collectPendingConfigSections(entries, tmpDir, templates),
    ).toHaveLength(1);
    expect(applyConfigSectionsAdded(entries, tmpDir, templates).appended).toBe(
      1,
    );
    const updated = fs.readFileSync(userConfigPath, "utf-8");
    expect(updated).toContain("max_spec_chars: 9400");
    // Second pass detects zero pending sections and is idempotent
    expect(
      collectPendingConfigSections(entries, tmpDir, templates),
    ).toHaveLength(0);
    expect(applyConfigSectionsAdded(entries, tmpDir, templates).appended).toBe(
      0,
    );
  });

  it("preserves existing default_workflow and default_base_branch in config.yaml template", () => {
    const configTemplatePath = path.resolve(
      import.meta.dirname,
      "../../src/templates/trellis/config.yaml",
    );
    const configTemplate = fs.readFileSync(configTemplatePath, "utf-8");
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: deep-craft\ndefault_base_branch: origin/dev_i18n\n",
      "utf-8",
    );

    const withWorkflow = preserveExistingConfigScalar(
      tmpDir,
      configTemplate,
      "default_workflow",
      /^(['"]?[A-Za-z0-9_-]+['"]?(?:\s+#.*)?)$/,
    );
    const withBase = preserveExistingConfigScalar(
      tmpDir,
      withWorkflow,
      "default_base_branch",
      /^(['"]?[A-Za-z0-9._/-]+['"]?(?:\s+#.*)?)$/,
    );

    expect(withBase).toContain("default_workflow: deep-craft");
    expect(withBase).not.toContain("# default_workflow:");
    expect(withBase).toContain("default_base_branch: origin/dev_i18n");
    expect(withBase).not.toContain("# default_base_branch:");

    // Regex metacharacters in key must not match unrelated keys like `defaultXworkflow`
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "defaultXworkflow: unexpected\n",
      "utf-8",
    );
    const unchanged = preserveExistingConfigScalar(
      tmpDir,
      configTemplate,
      "default.workflow",
      /^([A-Za-z0-9_-]+)$/,
    );
    expect(unchanged).toBe(configTemplate);
  });

  it("prunes stale symlink alias hashes while preserving canonical target hashes", () => {
    saveHashes(tmpDir, {
      ".agents/skills/trellis-meta/SKILL.md": "stale-alias-hash",
      ".cursor/skills/trellis-meta/SKILL.md": "canonical-hash",
      ".trellis/workflow.md": "wf-hash",
    });

    const removed = pruneStaleAliasHashes(tmpDir, [
      {
        aliasPath: ".agents/skills/trellis-meta/SKILL.md",
        canonicalPath: ".cursor/skills/trellis-meta/SKILL.md",
      },
    ]);

    expect(removed).toEqual([".agents/skills/trellis-meta/SKILL.md"]);
    expect(loadHashes(tmpDir)).toEqual({
      ".cursor/skills/trellis-meta/SKILL.md": "canonical-hash",
      ".trellis/workflow.md": "wf-hash",
    });
  });

  it.skipIf(process.platform === "win32")(
    "deduplicates symlinked alias template paths so .agents/skills -> ../.cursor/skills keeps canonical target only",
    () => {
      const symTmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-sym-dedup-"),
      );
      try {
        fs.mkdirSync(path.join(symTmpDir, ".cursor", "skills", "trellis-meta"), {
          recursive: true,
        });
        fs.mkdirSync(path.join(symTmpDir, ".agents"), { recursive: true });
        fs.symlinkSync(
          "../.cursor/skills",
          path.join(symTmpDir, ".agents", "skills"),
          "dir",
        );

        const templates = new Map<string, string>([
          [".agents/skills/trellis-meta/SKILL.md", "neutral content"],
          [".cursor/skills/trellis-meta/SKILL.md", "cursor content"],
          [".trellis/workflow.md", "wf content"],
        ]);

        const { templates: deduped, skippedAliases } =
          deduplicateSymlinkAliasTemplates(symTmpDir, templates, {});

        expect(deduped.has(".cursor/skills/trellis-meta/SKILL.md")).toBe(true);
        expect(deduped.has(".agents/skills/trellis-meta/SKILL.md")).toBe(false);
        expect(deduped.has(".trellis/workflow.md")).toBe(true);
        expect(skippedAliases).toEqual([
          {
            aliasPath: ".agents/skills/trellis-meta/SKILL.md",
            canonicalPath: ".cursor/skills/trellis-meta/SKILL.md",
          },
        ]);
      } finally {
        fs.rmSync(symTmpDir, { recursive: true, force: true });
      }
    },
  );
});

// =============================================================================
// Bounded-concurrency pool, mkdir dedup, parallel backup & atomic rollback
// =============================================================================

describe("parallel template I/O and rollback", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-parallel-io-"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("runWithConcurrency preserves order, caps concurrency, and settles in-flight work on error", async () => {
    let active = 0;
    let peak = 0;
    const delays = [30, 5, 20, 1, 15, 10];
    const results = await runWithConcurrency(
      delays,
      async (ms, idx) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, ms));
        active--;
        return idx * 10 + ms;
      },
      2,
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(results).toEqual([30, 15, 40, 31, 55, 60]);

    const started: number[] = [];
    let settledAfterFail = false;
    await expect(
      runWithConcurrency(
        [0, 1, 2, 3, 4, 5],
        async (item) => {
          started.push(item);
          if (item === 0) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            settledAfterFail = true;
            return item;
          }
          if (item === 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            throw new Error("boom-1");
          }
          return item;
        },
        2,
      ),
    ).rejects.toThrow("boom-1");
    expect(settledAfterFail).toBe(true);
    expect(started).toEqual([0, 1]);
  });

  it("applyTemplateWrites deduplicates mkdir, keeps deterministic log order, sets exec bits, and writes config.yaml atomically", async () => {
    const scriptsDir = path.join(tmpDir, ".trellis", "scripts", "common");
    const trellisDir = path.join(tmpDir, ".trellis");
    fs.mkdirSync(trellisDir, { recursive: true });
    const configPath = path.join(trellisDir, "config.yaml");
    fs.writeFileSync(configPath, "version: 1\n", "utf-8");

    const mkdirCalls: string[] = [];
    const realMkdir = fs.promises.mkdir.bind(fs.promises);
    vi.spyOn(fs.promises, "mkdir").mockImplementation((async (
      dirPath: fs.PathLike,
      options?: fs.MakeDirectoryOptions,
    ) => {
      mkdirCalls.push(String(dirPath));
      return realMkdir(dirPath, options);
    }) as typeof fs.promises.mkdir);

    const renameCalls: string[] = [];
    const realRename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, "rename").mockImplementation((async (
      oldPath: fs.PathLike,
      newPath: fs.PathLike,
    ) => {
      renameCalls.push(String(newPath));
      return realRename(oldPath, newPath);
    }) as typeof fs.promises.rename);

    const changes = {
      newFiles: [
        {
          path: path.join(scriptsDir, "a.py"),
          relativePath: ".trellis/scripts/common/a.py",
          newContent: "print('a')\n",
          status: "new" as const,
        },
        {
          path: path.join(scriptsDir, "b.py"),
          relativePath: ".trellis/scripts/common/b.py",
          newContent: "print('b')\n",
          status: "new" as const,
        },
        {
          path: path.join(scriptsDir, "c.sh"),
          relativePath: ".trellis/scripts/common/c.sh",
          newContent: "#!/bin/sh\necho c\n",
          status: "new" as const,
        },
      ],
      autoUpdateFiles: [
        {
          path: configPath,
          relativePath: ".trellis/config.yaml",
          newContent: "version: 2\n",
          status: "changed" as const,
        },
      ],
      changedFiles: [],
      unchangedFiles: [],
      userDeletedFiles: [],
      protectedPaths: [],
    };

    const result = await applyTemplateWrites(changes, { force: true });
    expect(result).toEqual({
      added: 3,
      autoUpdated: 1,
      updated: 0,
      skipped: 0,
      createdNew: 0,
    });
    expect(mkdirCalls).toHaveLength(1);
    expect(renameCalls).toEqual([configPath]);

    const logged = vi.mocked(console.log).mock.calls.flat().join("\n");
    const idxA = logged.indexOf("a.py");
    const idxB = logged.indexOf("b.py");
    const idxC = logged.indexOf("c.sh");
    expect(idxA).toBeGreaterThanOrEqual(0);
    expect(idxB).toBeGreaterThan(idxA);
    expect(idxC).toBeGreaterThan(idxB);

    if (process.platform !== "win32") {
      expect(fs.statSync(path.join(scriptsDir, "a.py")).mode & 0o777).toBe(
        0o755,
      );
      expect(fs.statSync(path.join(scriptsDir, "c.sh")).mode & 0o777).toBe(
        0o755,
      );
    }
    expect(fs.readFileSync(configPath, "utf-8")).toBe("version: 2\n");
  });

  it("applyTemplateWrites rolls back created newFiles and overwritten autoUpdateFiles on mid-batch error", async () => {
    const dir = path.join(tmpDir, ".trellis", "scripts");
    fs.mkdirSync(dir, { recursive: true });
    const existingPath = path.join(dir, "existing.py");
    fs.writeFileSync(existingPath, "original-bytes\n", "utf-8");
    if (process.platform !== "win32") {
      fs.chmodSync(existingPath, 0o640);
    }
    const createdPath = path.join(dir, "created.md");
    const failingPath = path.join(dir, "is-a-dir.md");
    fs.mkdirSync(failingPath);

    await expect(
      applyTemplateWrites(
        {
          newFiles: [
            {
              path: createdPath,
              relativePath: ".trellis/scripts/created.md",
              newContent: "new\n",
              status: "new",
            },
          ],
          autoUpdateFiles: [
            {
              path: existingPath,
              relativePath: ".trellis/scripts/existing.py",
              newContent: "updated\n",
              status: "changed",
            },
            {
              path: failingPath,
              relativePath: ".trellis/scripts/is-a-dir.md",
              newContent: "boom\n",
              status: "changed",
            },
          ],
          changedFiles: [],
          unchangedFiles: [],
          userDeletedFiles: [],
          protectedPaths: [],
        },
        { force: true },
      ),
    ).rejects.toThrow();

    expect(fs.existsSync(createdPath)).toBe(false);
    expect(fs.readFileSync(existingPath, "utf-8")).toBe("original-bytes\n");
    if (process.platform !== "win32") {
      expect(fs.statSync(existingPath).mode & 0o777).toBe(0o640);
    }
  });

  it("createFullBackup and createFullBackupAsync deduplicate mkdir and produce identical backups", async () => {
    const sharedDir = path.join(tmpDir, ".trellis", "scripts", "common");
    fs.mkdirSync(sharedDir, { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(path.join(sharedDir, `f${i}.py`), `content-${i}\n`);
    }

    const syncMkdirs: string[] = [];
    const realMkdirSync = fs.mkdirSync.bind(fs);
    vi.spyOn(fs, "mkdirSync").mockImplementation(((
      dirPath: fs.PathLike,
      options?: fs.MakeDirectoryOptions,
    ) => {
      syncMkdirs.push(String(dirPath));
      return realMkdirSync(dirPath, options);
    }) as typeof fs.mkdirSync);

    const asyncMkdirs: string[] = [];
    const realMkdirAsync = fs.promises.mkdir.bind(fs.promises);
    vi.spyOn(fs.promises, "mkdir").mockImplementation((async (
      dirPath: fs.PathLike,
      options?: fs.MakeDirectoryOptions,
    ) => {
      asyncMkdirs.push(String(dirPath));
      return realMkdirAsync(dirPath, options);
    }) as typeof fs.promises.mkdir);

    const syncDir = createFullBackup(tmpDir);
    const asyncDir = await createFullBackupAsync(tmpDir);

    expect(syncDir).not.toBeNull();
    expect(asyncDir).not.toBeNull();
    if (!syncDir || !asyncDir) {
      throw new Error("Expected both backup directories to be created");
    }

    // Only backup root + .trellis/scripts/common (2 unique dirs for 6 files).
    expect(syncMkdirs).toHaveLength(2);
    expect(asyncMkdirs).toHaveLength(2);

    const readTree = (root: string): Record<string, string> => {
      const out: Record<string, string> = {};
      const walk = (cur: string): void => {
        for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
          const full = path.join(cur, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else {
            out[path.relative(root, full)] = fs.readFileSync(full, "utf-8");
          }
        }
      };
      walk(root);
      return out;
    };

    expect(readTree(asyncDir)).toEqual(readTree(syncDir));
  });
});
