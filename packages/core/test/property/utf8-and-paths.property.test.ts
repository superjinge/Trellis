/**
 * Seeded fast-check property tests for core task directory naming, phase
 * inference, Grok cwd encoding round-trips, and git worktree family symmetry.
 */

import { describe, it, expect, afterAll } from "vitest";
import * as fc from "fast-check";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  validateTaskDirName,
  isValidTaskDirName,
} from "../../src/task/paths.js";
import { inferTaskPhase } from "../../src/task/phase.js";
import {
  grokProjectDirFromCwd,
  grokCwdFromProjectDir,
  resolveGitWorktreeFamily,
} from "../../src/mem/internal/paths.js";

const SEED = Number(process.env.FC_SEED ?? 20261231);

describe("property: task paths, phases, and mem path resolution", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-paths-pbt-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates canonical MM-DD-slug and 00-* system task names while rejecting traversal and bad dates", () => {
    const slugArb = fc
      .array(
        fc.stringMatching(/^[a-z0-9]+$/).filter((s) => s.length > 0 && s.length <= 10),
        { minLength: 1, maxLength: 4 },
      )
      .map((parts) => parts.join("-"));

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 31 }),
        slugArb,
        (mm, dd, slug) => {
          const month = String(mm).padStart(2, "0");
          const day = String(dd).padStart(2, "0");
          const name = `${month}-${day}-${slug}`;
          const parsed = validateTaskDirName(name);
          expect(parsed).toEqual({
            prefix: `${month}-${day}`,
            month,
            day,
            slug,
          });
          expect(isValidTaskDirName(name)).toBe(true);
        },
      ),
      { seed: SEED, numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("00-invalid-system"),
          fc.constant("13-01-bad-month"),
          fc.constant("00-01-bad-month"),
          fc.constant("01-00-bad-day"),
          fc.constant("01-32-bad-day"),
          fc.string({ minLength: 0, maxLength: 20 }).map((s) => `../${s}`),
          fc.string({ minLength: 0, maxLength: 20 }).map((s) => `01-01-${s}/x`),
          fc.string({ minLength: 0, maxLength: 20 }).map((s) => `01-01-${s}\0y`),
          fc.string({ minLength: 0, maxLength: 20 }).map((s) => `01-01-${s.toUpperCase()}Z`),
        ),
        (badName) => {
          expect(validateTaskDirName(badName)).toBeNull();
          expect(isValidTaskDirName(badName)).toBe(false);
        },
      ),
      { seed: SEED + 1, numRuns: 100 },
    );

    fc.assert(
      fc.property(slugArb, (slug) => {
        const name = `00-join-${slug}`;
        expect(validateTaskDirName(name)).toEqual({
          prefix: "00",
          month: null,
          day: null,
          slug: `join-${slug}`,
        });
      }),
      { seed: SEED + 2, numRuns: 50 },
    );
  });

  it("round-trips grokProjectDirFromCwd / grokCwdFromProjectDir and survives malformed percent-encoding", () => {
    const segmentArb = fc.string({ minLength: 1, maxLength: 12 }).filter(
      (s) =>
        !s.includes("/") &&
        !s.includes("\0") &&
        s !== "." &&
        s !== ".." &&
        !(process.platform === "win32" && s.includes("\\")),
    );

    fc.assert(
      fc.property(fc.array(segmentArb, { minLength: 1, maxLength: 4 }), (segs) => {
        const cwd = path.resolve("/", ...segs);
        const encodedDir = path.basename(grokProjectDirFromCwd(cwd));
        expect(grokCwdFromProjectDir(encodedDir)).toBe(cwd);
      }),
      { seed: SEED + 3, numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant("%"),
          fc.constant("%E0%A4%A"),
          fc.constant("abc%ZZdef"),
          fc.string({ maxLength: 30 }).map((s) => `%${s}`),
        ),
        (malformed) => {
          const decoded = grokCwdFromProjectDir(malformed);
          expect(decoded === undefined || typeof decoded === "string").toBe(true);
        },
      ),
      { seed: SEED + 4, numRuns: 50 },
    );
  });

  it("inferTaskPhase is total and exact over all statuses", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            "planning",
            "in_progress",
            "review",
            "completed",
            "done",
          ),
          fc.string({ maxLength: 24 }),
          fc.constant(null),
          fc.constant(undefined),
        ),
        (status) => {
          const phase = inferTaskPhase(status);
          if (status === "planning") expect(phase).toBe("plan");
          else if (status === "in_progress") expect(phase).toBe("implement");
          else if (status === "review") expect(phase).toBe("review");
          else if (status === "completed" || status === "done")
            expect(phase).toBe("completed");
          else expect(phase).toBe("unknown");
        },
      ),
      { seed: SEED + 5, numRuns: 100 },
    );
  });

  it("resolveGitWorktreeFamily is symmetric across main, linked worktrees, and nested subdirs while excluding sibling prefixes", () => {
    const mainRepo = path.join(tmpDir, "repo");
    const siblingRepo = path.join(tmpDir, "repo-evil");
    const wt1 = path.join(tmpDir, "wt-one");
    const wt2 = path.join(tmpDir, "wt-two");
    fs.mkdirSync(path.join(mainRepo, "packages", "core"), { recursive: true });
    fs.mkdirSync(siblingRepo, { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "README.md"), "init\n");

    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    git(mainRepo, "init", "-b", "main");
    git(mainRepo, "config", "user.email", "test@example.com");
    git(mainRepo, "config", "user.name", "Test");
    git(mainRepo, "add", "README.md");
    git(mainRepo, "commit", "-m", "init");
    git(mainRepo, "worktree", "add", "-b", "feat/wt1", wt1, "main");
    git(mainRepo, "worktree", "add", "-b", "feat/wt2", wt2, "main");

    const expectedRoots = new Set(
      [mainRepo, wt1, wt2].map((p) => fs.realpathSync(p)),
    );
    const siblingReal = fs.realpathSync(siblingRepo);

    const canonSet = (items: readonly string[]): Set<string> =>
      new Set(
        items.map((p) => {
          try {
            return fs.realpathSync(p);
          } catch {
            return p.startsWith("/var/") ? `/private${p}` : path.resolve(p);
          }
        }),
      );

    const familyFromMain = canonSet(resolveGitWorktreeFamily(mainRepo));
    const familyFromWt1 = canonSet(resolveGitWorktreeFamily(wt1));
    const familyFromWt2 = canonSet(resolveGitWorktreeFamily(wt2));

    expect(familyFromMain).toEqual(expectedRoots);
    expect(familyFromWt1).toEqual(expectedRoots);
    expect(familyFromWt2).toEqual(expectedRoots);
    expect(familyFromMain.has(siblingReal)).toBe(false);

    // Subdirectory offset is preserved across the worktree family.
    const subFamily = canonSet(
      resolveGitWorktreeFamily(path.join(mainRepo, "packages", "core")),
    );
    for (const root of expectedRoots) {
      expect(subFamily.has(path.join(root, "packages", "core"))).toBe(true);
      expect(subFamily.has(root)).toBe(false);
    }
  });
});
