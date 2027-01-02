import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  computeHash,
  loadHashes,
  loadHashesChecked,
  saveHashes,
  commitHashManifestChanges,
  updateHashes,
  updateHashFromFile,
  removeHash,
  renameHash,
  isTemplateModified,
  matchesOriginalTemplate,
  getModificationStatus,
  initializeHashes,
} from "../../src/utils/template-hash.js";

// =============================================================================
// computeHash — pure function (EASY)
// =============================================================================

describe("computeHash", () => {
  it("returns a 64-character hex string (SHA256)", () => {
    const hash = computeHash("hello");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("returns consistent hash for same input", () => {
    const hash1 = computeHash("test content");
    const hash2 = computeHash("test content");
    expect(hash1).toBe(hash2);
  });

  it("returns different hash for different input", () => {
    const hash1 = computeHash("content A");
    const hash2 = computeHash("content B");
    expect(hash1).not.toBe(hash2);
  });

  it("handles empty string", () => {
    const hash = computeHash("");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("handles unicode content", () => {
    const hash = computeHash("你好世界 🌍");
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("produces known SHA256 for 'hello'", () => {
    // Known SHA256 of "hello"
    expect(computeHash("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("produces same hash for CRLF and LF content (line-ending normalization)", () => {
    // Cross-platform contract: hash must be stable regardless of host line endings.
    // Without normalization, a file checked out on Windows (CRLF) would not
    // match its template hash computed on Linux/macOS (LF).
    const lf = "line1\nline2\nline3";
    const crlf = "line1\r\nline2\r\nline3";
    expect(computeHash(crlf)).toBe(computeHash(lf));
  });

  it("normalizes mixed CRLF/LF content", () => {
    const mixed = "line1\r\nline2\nline3\r\n";
    const lf = "line1\nline2\nline3\n";
    expect(computeHash(mixed)).toBe(computeHash(lf));
  });
});

// =============================================================================
// loadHashes / saveHashes — fs operations (MEDIUM)
// =============================================================================

describe("loadHashes / saveHashes", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    // Create .trellis directory for hashes file
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("loadHashes returns empty object when file does not exist", () => {
    const hashes = loadHashes(tmpDir);
    expect(hashes).toEqual({});
  });

  it("saveHashes writes and loadHashes reads back correctly", () => {
    const data = { "file.txt": "abc123", "dir/file.md": "def456" };
    saveHashes(tmpDir, data);

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual(data);
  });

  it("loadHashes returns empty object for invalid JSON", () => {
    const hashesPath = path.join(tmpDir, ".trellis", ".template-hashes.json");
    fs.writeFileSync(hashesPath, "not valid json");

    const hashes = loadHashes(tmpDir);
    expect(hashes).toEqual({});
  });

  it("saveHashes overwrites existing data", () => {
    saveHashes(tmpDir, { old: "hash" });
    saveHashes(tmpDir, { new: "hash2" });

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual({ new: "hash2" });
    expect(loaded).not.toHaveProperty("old");
  });
});

// =============================================================================
// updateHashes — incremental update
// =============================================================================

describe("updateHashes", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("adds new entries without removing existing ones", () => {
    saveHashes(tmpDir, { existing: "hash1" });

    const files = new Map<string, string>();
    files.set("new-file.txt", "content");
    updateHashes(tmpDir, files);

    const loaded = loadHashes(tmpDir);
    expect(loaded).toHaveProperty("existing", "hash1");
    expect(loaded).toHaveProperty("new-file.txt");
    expect(loaded["new-file.txt"]).toBe(computeHash("content"));
  });

  it("overwrites hash for existing path", () => {
    saveHashes(tmpDir, { "file.txt": "old-hash" });

    const files = new Map<string, string>();
    files.set("file.txt", "new content");
    updateHashes(tmpDir, files);

    const loaded = loadHashes(tmpDir);
    expect(loaded["file.txt"]).toBe(computeHash("new content"));
    expect(loaded["file.txt"]).not.toBe("old-hash");
  });
});

// =============================================================================
// updateHashFromFile — reads file and updates hash
// =============================================================================

describe("updateHashFromFile", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("updates hash from actual file content", () => {
    const content = "file content here";
    fs.writeFileSync(path.join(tmpDir, "test.txt"), content);

    updateHashFromFile(tmpDir, "test.txt");

    const loaded = loadHashes(tmpDir);
    expect(loaded["test.txt"]).toBe(computeHash(content));
  });

  it("does nothing when file does not exist", () => {
    saveHashes(tmpDir, { other: "hash" });
    updateHashFromFile(tmpDir, "nonexistent.txt");

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual({ other: "hash" });
    expect(loaded).not.toHaveProperty("nonexistent.txt");
  });
});

// =============================================================================
// removeHash
// =============================================================================

describe("removeHash", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes specified entry", () => {
    saveHashes(tmpDir, { "a.txt": "hash1", "b.txt": "hash2" });
    removeHash(tmpDir, "a.txt");

    const loaded = loadHashes(tmpDir);
    expect(loaded).not.toHaveProperty("a.txt");
    expect(loaded).toHaveProperty("b.txt", "hash2");
  });

  it("does not crash when removing nonexistent key", () => {
    saveHashes(tmpDir, { "a.txt": "hash1" });
    expect(() => removeHash(tmpDir, "nonexistent")).not.toThrow();

    const loaded = loadHashes(tmpDir);
    expect(loaded).toHaveProperty("a.txt", "hash1");
  });
});

// =============================================================================
// renameHash
// =============================================================================

describe("renameHash", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("moves hash from old path to new path", () => {
    saveHashes(tmpDir, { "old.txt": "hash1" });
    renameHash(tmpDir, "old.txt", "new.txt");

    const loaded = loadHashes(tmpDir);
    expect(loaded).not.toHaveProperty("old.txt");
    expect(loaded).toHaveProperty("new.txt", "hash1");
  });

  it("does nothing when old path does not exist in hashes", () => {
    saveHashes(tmpDir, { "other.txt": "hash1" });
    renameHash(tmpDir, "nonexistent.txt", "new.txt");

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual({ "other.txt": "hash1" });
    expect(loaded).not.toHaveProperty("new.txt");
  });
});

// =============================================================================
// isTemplateModified
// =============================================================================

describe("isTemplateModified", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns false when file does not exist", () => {
    const result = isTemplateModified(tmpDir, "missing.txt", {});
    expect(result).toBe(false);
  });

  it("returns true when no stored hash (conservative)", () => {
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "content");
    const result = isTemplateModified(tmpDir, "file.txt", {});
    expect(result).toBe(true);
  });

  it("returns false when file matches stored hash", () => {
    const content = "original content";
    fs.writeFileSync(path.join(tmpDir, "file.txt"), content);
    const hashes = { "file.txt": computeHash(content) };

    const result = isTemplateModified(tmpDir, "file.txt", hashes);
    expect(result).toBe(false);
  });

  it("returns true when file content differs from stored hash", () => {
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "modified content");
    const hashes = { "file.txt": computeHash("original content") };

    const result = isTemplateModified(tmpDir, "file.txt", hashes);
    expect(result).toBe(true);
  });
});

// =============================================================================
// matchesOriginalTemplate
// =============================================================================

describe("matchesOriginalTemplate", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns false when file does not exist", () => {
    expect(matchesOriginalTemplate(tmpDir, "missing.txt", "content")).toBe(false);
  });

  it("returns true when file matches original content exactly", () => {
    const content = "template content";
    fs.writeFileSync(path.join(tmpDir, "file.txt"), content);
    expect(matchesOriginalTemplate(tmpDir, "file.txt", content)).toBe(true);
  });

  it("returns false when file content differs", () => {
    fs.writeFileSync(path.join(tmpDir, "file.txt"), "modified");
    expect(matchesOriginalTemplate(tmpDir, "file.txt", "original")).toBe(false);
  });
});

// =============================================================================
// getModificationStatus — batch check
// =============================================================================

describe("getModificationStatus", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns Map with correct status for each file", () => {
    const content1 = "unmodified";
    const content2 = "modified content";
    fs.writeFileSync(path.join(tmpDir, "a.txt"), content1);
    fs.writeFileSync(path.join(tmpDir, "b.txt"), content2);

    const hashes = {
      "a.txt": computeHash(content1),
      "b.txt": computeHash("original content"),
    };

    const status = getModificationStatus(tmpDir, ["a.txt", "b.txt"], hashes);
    expect(status.get("a.txt")).toBe(false); // unmodified
    expect(status.get("b.txt")).toBe(true); // modified
  });

  it("handles missing files", () => {
    const status = getModificationStatus(tmpDir, ["nonexistent.txt"], {});
    expect(status.get("nonexistent.txt")).toBe(false);
  });
});

// =============================================================================
// initializeHashes — scans directories
// =============================================================================

describe("initializeHashes", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns 0 when no template directories exist", () => {
    // Create .trellis dir for saving hashes but no template files
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    const count = initializeHashes(tmpDir);
    expect(count).toBe(0);
  });

  it("hashes files in .trellis/ and tracked platform paths", () => {
    // .trellis/ is always walked recursively. Platform paths (.claude/, etc.)
    // are hashed only when explicitly listed in `trackedPaths` — the source-
    // of-truth set captured by `startRecordingWrites` during init.
    fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "scripts", "task.py"),
      "print('hello')",
    );

    fs.mkdirSync(path.join(tmpDir, ".claude", "commands"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "commands", "start.md"),
      "# Start",
    );

    const count = initializeHashes(tmpDir, {
      trackedPaths: new Set([".claude/commands/start.md"]),
    });
    expect(count).toBeGreaterThanOrEqual(2);

    const hashes = loadHashes(tmpDir);
    expect(hashes).toHaveProperty(".trellis/scripts/task.py");
    expect(hashes).toHaveProperty(".claude/commands/start.md");
  });

  it.each(["config.yaml", "workflow.md", "scripts/task.py"])(
    "preserves the %s baseline when adding a platform (#620)",
    (relativePath) => {
      const workflowPath = `.trellis/${relativePath}`;
      const fullPath = path.join(tmpDir, workflowPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, "original template\n");
      initializeHashes(tmpDir);
      const baseline = loadHashes(tmpDir)[workflowPath];

      fs.writeFileSync(fullPath, "user customization\n");
      const platformPath = ".codex/config.toml";
      fs.mkdirSync(path.join(tmpDir, ".codex"));
      fs.writeFileSync(
        path.join(tmpDir, platformPath),
        "new platform template\n",
      );
      initializeHashes(tmpDir, {
        trackedPaths: new Set([platformPath]),
        merge: true,
      });

      const hashes = loadHashes(tmpDir);
      expect(hashes[workflowPath]).toBe(baseline);
      expect(isTemplateModified(tmpDir, workflowPath, hashes)).toBe(true);
      expect(hashes[platformPath]).toBe(computeHash("new platform template\n"));
    },
  );

  it("does not adopt untracked workflow files when merging (#620)", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"));
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      "custom workflow\n",
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis", "hooks.local.json"), "{}\n");
    saveHashes(tmpDir, { ".claude/commands/continue.md": "existing-baseline" });

    initializeHashes(tmpDir, { trackedPaths: new Set(), merge: true });

    expect(loadHashes(tmpDir)).toEqual({
      ".claude/commands/continue.md": "existing-baseline",
    });
  });

  it("tracks recorded workflow writes and retains exclusions when merging", () => {
    const writes = new Map([
      [".trellis/scripts/new.py", "print('new')\n"],
      [".trellis/spec/backend/index.md", "user spec\n"],
      [".trellis/tasks/demo/task.json", "{}\n"],
    ]);
    for (const [relativePath, content] of writes) {
      const fullPath = path.join(tmpDir, relativePath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
    }

    initializeHashes(tmpDir, {
      trackedPaths: new Set(writes.keys()),
      merge: true,
    });

    expect(loadHashes(tmpDir)).toEqual({
      ".trellis/scripts/new.py": computeHash("print('new')\n"),
    });
  });

  it("does NOT hash platform-dir files that are not in trackedPaths", () => {
    // Regression: blind directory walks swept user-owned runtime data
    // (.codex/sessions/*, .claude/projects/*, user-added skills, pre-existing
    // AGENTS.md) into the manifest, so uninstall later unlinked them.
    // Now: only paths trellis actually wrote (recorded via writeFile) make
    // it into the platform/root section of the manifest.
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });

    const userSession = path.join(
      tmpDir,
      ".codex",
      "sessions",
      "2026",
      "x.jsonl",
    );
    fs.mkdirSync(path.dirname(userSession), { recursive: true });
    fs.writeFileSync(userSession, "user chat data\n");

    const userAgents = path.join(tmpDir, "AGENTS.md");
    fs.writeFileSync(userAgents, "user's own AGENTS.md\n");

    // No trackedPaths -> no platform/root coverage.
    initializeHashes(tmpDir, { trackedPaths: new Set() });
    const hashes = loadHashes(tmpDir);

    expect(hashes).not.toHaveProperty(".codex/sessions/2026/x.jsonl");
    expect(hashes).not.toHaveProperty("AGENTS.md");
  });

  it("excludes workspace and tasks directories", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis", "workspace"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".trellis", "workspace", "data.md"), "user data");
    fs.mkdirSync(path.join(tmpDir, ".trellis", "tasks"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".trellis", "tasks", "task.json"), "{}");

    const count = initializeHashes(tmpDir);
    const hashes = loadHashes(tmpDir);

    // These should be excluded
    expect(hashes).not.toHaveProperty(".trellis/workspace/data.md");
    expect(hashes).not.toHaveProperty(".trellis/tasks/task.json");
    expect(count).toBe(0);
  });

  it("excludes spec/ directory files from hashing", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "guides"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "frontend"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "backend"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, ".trellis", "spec", "guides", "index.md"), "# Guides");
    fs.writeFileSync(path.join(tmpDir, ".trellis", "spec", "frontend", "index.md"), "# Frontend");
    fs.writeFileSync(path.join(tmpDir, ".trellis", "spec", "backend", "index.md"), "# Backend");

    const count = initializeHashes(tmpDir);
    const hashes = loadHashes(tmpDir);

    // All spec/ files should be excluded
    expect(hashes).not.toHaveProperty(".trellis/spec/guides/index.md");
    expect(hashes).not.toHaveProperty(".trellis/spec/frontend/index.md");
    expect(hashes).not.toHaveProperty(".trellis/spec/backend/index.md");
    expect(count).toBe(0);
  });

  it("collectFiles returns POSIX-normalized paths (no backslashes)", () => {
    // Even on Windows where path.join uses `\`, our collected paths must
    // be POSIX so they can be used as cross-platform hash keys.
    fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts", "common"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "scripts", "common", "task.py"),
      "print('x')",
    );

    initializeHashes(tmpDir);
    const hashes = loadHashes(tmpDir);

    for (const key of Object.keys(hashes)) {
      expect(key).not.toContain("\\");
    }
    // And confirm the expected POSIX key is present
    expect(hashes).toHaveProperty(".trellis/scripts/common/task.py");
  });

  it("does not exclude generated update-spec skills from hashing", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    const skillPath = path.join(
      tmpDir,
      ".pi",
      "skills",
      "trellis-update-spec",
      "SKILL.md",
    );
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, "# Update Spec");

    // Old EXCLUDE_FROM_HASH had a "spec/" pattern that incorrectly matched
    // `.pi/skills/trellis-update-spec/`. The new model doesn't use that
    // exclusion at all for platform dirs (they're driven by trackedPaths),
    // so as long as the path is tracked it lands in the manifest regardless
    // of whether its name contains "spec".
    const count = initializeHashes(tmpDir, {
      trackedPaths: new Set([".pi/skills/trellis-update-spec/SKILL.md"]),
    });
    const hashes = loadHashes(tmpDir);

    expect(hashes).toHaveProperty(
      ".pi/skills/trellis-update-spec/SKILL.md",
    );
    expect(count).toBe(1);
  });
});

// =============================================================================
// Cross-platform: POSIX keys + schema v2 + legacy migration + CRLF
// =============================================================================

describe("cross-platform hash storage (POSIX keys + v2 schema)", () => {
  let tmpDir: string;
  const HASHES_REL = path.join(".trellis", ".template-hashes.json");

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-test-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("updateHashes normalizes Windows-style keys to POSIX", () => {
    const files = new Map<string, string>();
    files.set("a\\b\\c.txt", "content");
    updateHashes(tmpDir, files);

    const loaded = loadHashes(tmpDir);
    expect(loaded).toHaveProperty("a/b/c.txt");
    expect(loaded).not.toHaveProperty("a\\b\\c.txt");

    // Verify the on-disk JSON also has POSIX keys
    const raw = fs.readFileSync(path.join(tmpDir, HASHES_REL), "utf-8");
    const parsed = JSON.parse(raw);
    expect(Object.keys(parsed.hashes)).toContain("a/b/c.txt");
    for (const key of Object.keys(parsed.hashes)) {
      expect(key).not.toContain("\\");
    }
  });

  it("saveHashes writes schema v2 envelope with __version + hashes", () => {
    saveHashes(tmpDir, { foo: "abc", "bar/baz": "def" });

    const raw = fs.readFileSync(path.join(tmpDir, HASHES_REL), "utf-8");
    const parsed = JSON.parse(raw);

    expect(parsed).toHaveProperty("__version", 2);
    expect(parsed).toHaveProperty("hashes");
    expect(parsed.hashes).toEqual({ foo: "abc", "bar/baz": "def" });
  });

  it("saveHashes normalizes backslash keys at write time", () => {
    saveHashes(tmpDir, { "win\\path\\file.txt": "hash1" });

    const raw = fs.readFileSync(path.join(tmpDir, HASHES_REL), "utf-8");
    const parsed = JSON.parse(raw);

    expect(parsed.hashes).toHaveProperty("win/path/file.txt");
    expect(parsed.hashes).not.toHaveProperty("win\\path\\file.txt");
  });

  it("loadHashes returns {} for legacy flat-format file (no __version)", () => {
    // Simulate an existing user's file from before the v2 schema. Both the
    // backslash key AND the missing schema version should trigger discard.
    const legacy = {
      ".trellis\\config.yaml": "deadbeef",
      ".claude/commands/start.md": "cafebabe",
    };
    fs.writeFileSync(
      path.join(tmpDir, HASHES_REL),
      JSON.stringify(legacy, null, 2),
    );

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual({});
  });

  it("loadHashes returns {} for unknown __version", () => {
    fs.writeFileSync(
      path.join(tmpDir, HASHES_REL),
      JSON.stringify({ __version: 999, hashes: { foo: "bar" } }),
    );

    const loaded = loadHashes(tmpDir);
    expect(loaded).toEqual({});
  });

  it("isTemplateModified returns false when only line endings differ", () => {
    // Write LF content, store its hash.
    const lfContent = "first line\nsecond line\nthird line\n";
    const filePath = path.join(tmpDir, "doc.md");
    fs.writeFileSync(filePath, lfContent);

    updateHashes(tmpDir, new Map([["doc.md", lfContent]]));
    const hashes = loadHashes(tmpDir);

    // Now overwrite the same file with CRLF version of identical content.
    const crlfContent = "first line\r\nsecond line\r\nthird line\r\n";
    fs.writeFileSync(filePath, crlfContent);

    expect(isTemplateModified(tmpDir, "doc.md", hashes)).toBe(false);
  });

  it("legacy file is discarded then initializeHashes regenerates v2", () => {
    // Plant a legacy flat-format hashes file.
    fs.writeFileSync(
      path.join(tmpDir, HASHES_REL),
      JSON.stringify({ ".trellis\\config.yaml": "deadbeef" }),
    );

    // Stage some real files to pick up.
    fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "scripts", "task.py"),
      "print('hello')",
    );

    initializeHashes(tmpDir);

    const raw = fs.readFileSync(path.join(tmpDir, HASHES_REL), "utf-8");
    const parsed = JSON.parse(raw);

    expect(parsed.__version).toBe(2);
    // Legacy bogus key is gone
    expect(parsed.hashes).not.toHaveProperty(".trellis\\config.yaml");
    expect(parsed.hashes).not.toHaveProperty(".trellis/config.yaml");
    // Newly hashed file is present with POSIX key
    expect(parsed.hashes).toHaveProperty(".trellis/scripts/task.py");
  });

  it("removeHash and renameHash work with backslash inputs", () => {
    saveHashes(tmpDir, { "a/b.txt": "hash1", "c/d.txt": "hash2" });

    // Caller passes backslashes — should still find/remove the POSIX key.
    removeHash(tmpDir, "a\\b.txt");
    let loaded = loadHashes(tmpDir);
    expect(loaded).not.toHaveProperty("a/b.txt");
    expect(loaded).toHaveProperty("c/d.txt", "hash2");

    renameHash(tmpDir, "c\\d.txt", "e\\f.txt");
    loaded = loadHashes(tmpDir);
    expect(loaded).not.toHaveProperty("c/d.txt");
    expect(loaded).toHaveProperty("e/f.txt", "hash2");
  });

  it("loadHashesChecked classifies missing, legacy, corrupt, unsupported_version, and ok with userDeleted", () => {
    const hashFile = path.join(tmpDir, HASHES_REL);

    expect(loadHashesChecked(tmpDir)).toEqual({
      status: "missing",
      hashes: {},
      userDeleted: new Set(),
    });

    fs.writeFileSync(hashFile, JSON.stringify({ "old.md": "abc" }));
    expect(loadHashesChecked(tmpDir)).toEqual({
      status: "legacy",
      hashes: {},
      userDeleted: new Set(),
    });

    fs.writeFileSync(hashFile, "{ broken json");
    expect(loadHashesChecked(tmpDir).status).toBe("corrupt");

    fs.writeFileSync(hashFile, "[]");
    expect(loadHashesChecked(tmpDir).status).toBe("corrupt");

    fs.writeFileSync(hashFile, JSON.stringify({ __version: 2, hashes: "bad" }));
    expect(loadHashesChecked(tmpDir).status).toBe("corrupt");

    fs.writeFileSync(
      hashFile,
      JSON.stringify({ __version: 2, hashes: { "a.md": 123 } }),
    );
    expect(loadHashesChecked(tmpDir).status).toBe("corrupt");

    fs.writeFileSync(
      hashFile,
      JSON.stringify({ __version: 2, hashes: {}, userDeleted: [1] }),
    );
    expect(loadHashesChecked(tmpDir).status).toBe("corrupt");

    fs.writeFileSync(
      hashFile,
      JSON.stringify({ __version: 3, hashes: { "a.md": "h" } }),
    );
    const unsupported = loadHashesChecked(tmpDir);
    expect(unsupported.status).toBe("unsupported_version");
    if (unsupported.status === "unsupported_version") {
      expect(unsupported.version).toBe(3);
    }

    fs.writeFileSync(
      hashFile,
      JSON.stringify({
        __version: 2,
        hashes: { "a\\b.md": "hash-ab" },
        userDeleted: ["x\\y.md", "z.md"],
      }),
    );
    const ok = loadHashesChecked(tmpDir);
    expect(ok).toEqual({
      status: "ok",
      hashes: { "a/b.md": "hash-ab" },
      userDeleted: new Set(["x/y.md", "z.md"]),
    });
  });

  it("saveHashes omits empty userDeleted and persists sorted unique POSIX entries when non-empty", () => {
    const hashFile = path.join(tmpDir, HASHES_REL);

    saveHashes(tmpDir, { "a.md": "h1" }, new Set());
    const cleanRaw = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as Record<
      string,
      unknown
    >;
    expect(cleanRaw).toEqual({ __version: 2, hashes: { "a.md": "h1" } });
    expect("userDeleted" in cleanRaw).toBe(false);

    saveHashes(tmpDir, { "a.md": "h1" }, ["b\\c.md", "a.md", "b/c.md"]);
    const withDeleted = JSON.parse(
      fs.readFileSync(hashFile, "utf-8"),
    ) as Record<string, unknown>;
    expect(withDeleted).toEqual({
      __version: 2,
      hashes: { "a.md": "h1" },
      userDeleted: ["a.md", "b/c.md"],
    });
  });

  it("commitHashManifestChanges merges files, prunes userDeleted, and refuses corrupt manifests", () => {
    const hashFile = path.join(tmpDir, HASHES_REL);
    saveHashes(tmpDir, { "keep.md": "h-keep", "del.md": "h-del" }, [
      "restored.md",
    ]);

    commitHashManifestChanges(
      tmpDir,
      new Map([
        ["added.md", "added content"],
        ["restored.md", "restored content"],
      ]),
      ["del.md"],
    );

    const ok = loadHashesChecked(tmpDir);
    expect(ok).toEqual({
      status: "ok",
      hashes: {
        "keep.md": "h-keep",
        "added.md": computeHash("added content"),
        "restored.md": computeHash("restored content"),
      },
      userDeleted: new Set(["del.md"]),
    });

    fs.writeFileSync(hashFile, "{ corrupt");
    expect(() =>
      commitHashManifestChanges(tmpDir, new Map([["x.md", "x"]]), []),
    ).toThrow(/Refusing to update/);
    expect(fs.readFileSync(hashFile, "utf-8")).toBe("{ corrupt");
  });

  it("mutation helpers preserve userDeleted, clear re-tracked targets, and refuse corrupt manifests", () => {
    const hashFile = path.join(tmpDir, HASHES_REL);
    const liveFile = path.join(tmpDir, "live.md");
    fs.writeFileSync(liveFile, "live content");

    saveHashes(tmpDir, { "old.md": "h-old", "drop.md": "h-drop" }, [
      "gone.md",
      "readded.md",
      "renamed.md",
    ]);

    updateHashes(tmpDir, new Map([["readded.md", "back"]]));
    updateHashFromFile(tmpDir, "live.md");
    removeHash(tmpDir, "drop.md");
    renameHash(tmpDir, "old.md", "renamed.md");

    const after = loadHashesChecked(tmpDir);
    expect(after).toEqual({
      status: "ok",
      hashes: {
        "readded.md": computeHash("back"),
        "live.md": computeHash("live content"),
        "renamed.md": "h-old",
      },
      userDeleted: new Set(["gone.md"]),
    });

    const mergeFile = path.join(tmpDir, ".trellis", "config.yaml");
    fs.mkdirSync(path.dirname(mergeFile), { recursive: true });
    fs.writeFileSync(mergeFile, "version: 1\n");
    initializeHashes(tmpDir, {
      merge: true,
      trackedPaths: new Set([".trellis/config.yaml"]),
    });
    const afterMerge = loadHashesChecked(tmpDir);
    expect(afterMerge.status).toBe("ok");
    if (afterMerge.status === "ok") {
      expect(afterMerge.userDeleted).toEqual(new Set(["gone.md"]));
      expect(afterMerge.hashes[".trellis/config.yaml"]).toBe(
        computeHash("version: 1\n"),
      );
    }

    fs.writeFileSync(hashFile, "{ corrupt");
    expect(() => updateHashes(tmpDir, new Map([["a.md", "a"]]))).toThrow(
      /Refusing to update/,
    );
    expect(() => removeHash(tmpDir, "drop.md")).toThrow(/Refusing to update/);
    expect(() => renameHash(tmpDir, "a.md", "b.md")).toThrow(
      /Refusing to update/,
    );
    expect(fs.readFileSync(hashFile, "utf-8")).toBe("{ corrupt");
  });

  it("computeHash matches legacy SHA-256 across LF, CRLF, lone CR, mixed, empty, and multi-byte UTF-8 and skips replace on LF-clean input", () => {
    const legacyCompute = (input: string): string =>
      createHash("sha256")
        .update(input.replace(/\r\n/g, "\n"), "utf-8")
        .digest("hex");

    const cases = [
      "",
      "simple\nlf\nonly\n",
      "windows\r\ncrlf\r\nlines\r\n",
      "lone\rcarriage\rreturn",
      "mixed\r\nendings\rhere\nand\r\nthere",
      "你好世界 🚀\r\ncafé e\u0301\n中文\r末尾",
    ];

    for (const input of cases) {
      expect(computeHash(input)).toBe(legacyCompute(input));
    }

    // CRLF and LF produce identical hashes; lone \r stays distinct from \n.
    expect(computeHash("a\r\nb\r\n")).toBe(computeHash("a\nb\n"));
    expect(computeHash("a\rb")).not.toBe(computeHash("a\nb"));

    const replaceSpy = vi.spyOn(String.prototype, "replace");
    let lfCalls = -1;
    let crlfCalls = -1;
    try {
      computeHash("no carriage returns\nanywhere\n你好\n");
      lfCalls = replaceSpy.mock.calls.length;
      computeHash("has\r\ncrlf\n");
      crlfCalls = replaceSpy.mock.calls.length - lfCalls;
    } finally {
      replaceSpy.mockRestore();
    }
    expect(lfCalls).toBe(0);
    expect(crlfCalls).toBe(1);
  });

  it("commitHashManifestChanges and initializeHashes each write .template-hashes.json exactly once per batch", () => {
    const manifestWrites: string[] = [];
    const realWriteFileSync = fs.writeFileSync.bind(fs);
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation(((
      filePath: fs.PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: fs.WriteFileOptions,
    ) => {
      if (String(filePath).includes(".template-hashes.json")) {
        manifestWrites.push(String(filePath));
      }
      return realWriteFileSync(filePath, data, options);
    }) as typeof fs.writeFileSync);

    try {
      fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts"), {
        recursive: true,
      });
      fs.writeFileSync(path.join(tmpDir, ".trellis", "scripts", "a.py"), "a\n");
      fs.writeFileSync(path.join(tmpDir, ".trellis", "scripts", "b.py"), "b\n");
      fs.writeFileSync(path.join(tmpDir, "root.md"), "root\n");

      manifestWrites.length = 0;
      initializeHashes(tmpDir, {
        trackedPaths: new Set(["root.md"]),
      });
      expect(manifestWrites).toHaveLength(1);

      manifestWrites.length = 0;
      commitHashManifestChanges(
        tmpDir,
        new Map([
          ["x.md", "x\n"],
          ["y.md", "y\r\n"],
          ["z.md", "z\n"],
        ]),
        [".trellis/scripts/a.py", ".trellis/scripts/b.py"],
      );
      expect(manifestWrites).toHaveLength(1);

      const loaded = loadHashesChecked(tmpDir);
      expect(loaded.status).toBe("ok");
      if (loaded.status === "ok") {
        expect(loaded.hashes["y.md"]).toBe(computeHash("y\n"));
        expect(loaded.hashes[".trellis/scripts/a.py"]).toBeUndefined();
        expect(loaded.userDeleted).toEqual(
          new Set([".trellis/scripts/a.py", ".trellis/scripts/b.py"]),
        );
      }
    } finally {
      spy.mockRestore();
    }
  });
});
