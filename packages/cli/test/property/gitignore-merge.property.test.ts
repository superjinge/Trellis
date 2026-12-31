/**
 * Seeded fast-check differential property tests for:
 *   A. `mergeTrellisGitignore` against `git check-ignore`
 *   B. `syncLinkedWorktreeCustomizations` against `git status --porcelain`
 */

import { describe, it, expect, afterAll } from "vitest";
import * as fc from "fast-check";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { mergeTrellisGitignore } from "../../src/utils/gitignore-merge.js";
import { syncLinkedWorktreeCustomizations } from "../../src/utils/worktree-bootstrap.js";

const SEED = Number(process.env.FC_SEED ?? 20261231);

function checkIgnoredBatch(
  repoRoot: string,
  relPaths: readonly string[],
): Set<string> {
  const res = spawnSync("git", ["-C", repoRoot, "check-ignore", "--stdin", "-z"], {
    input: relPaths.join("\0") + "\0",
    encoding: "utf-8",
  });
  const ignored = new Set<string>();
  if (res.stdout) {
    for (const entry of res.stdout.split("\0")) {
      if (entry.length > 0) ignored.add(entry);
    }
  }
  return ignored;
}

describe("property: gitignore merge & worktree bootstrap vs git", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-gi-pbt-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const userLineArb = fc.constantFrom(
    "",
    "# user comment",
    ".developer",
    "hooks.local.json",
    ".runtime/",
    "**/.runtime/**",
    "!**/.runtime/**/",
    "*.tmp",
    "!hooks.local.json",
    "!.runtime/keep.json",
    "!.runtime/sub/deep/keep.json",
    "!.agents/sub/keep.md",
    "!custom.tmp",
    "!**/*.keep",
    "my-cache/",
    "custom.log",
  );

  it("satisfies idempotency, BOM/newline preservation, and verbatim user-suffix preservation", () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.constantFrom("\n", "\r\n"),
        fc.array(userLineArb, { minLength: 0, maxLength: 10 }),
        (hasBom, eol, lines) => {
          const body = lines.join(eol) + (lines.length > 0 ? eol : "");
          const input = (hasBom ? "\uFEFF" : "") + body;
          const once = mergeTrellisGitignore(input);
          const twice = mergeTrellisGitignore(once);

          expect(twice).toBe(once);
          if (hasBom) expect(once.startsWith("\uFEFF")).toBe(true);
          expect(once.endsWith(body)).toBe(true);
          if (once !== input && body.includes("\r\n")) {
            const prefix = once.slice(0, once.length - body.length);
            expect(prefix).toContain("\r\n");
          }
        },
      ),
      { seed: SEED, numRuns: 150 },
    );
  });

  it("preserves user negations and tracked workflow files while ignoring bundled local state (differential vs git check-ignore)", { timeout: 30_000 }, () => {
    const repo = path.join(tmpDir, "gi-oracle");
    const trellisDir = path.join(repo, ".trellis");
    fs.mkdirSync(path.join(trellisDir, ".runtime", "sub", "deep"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(trellisDir, ".agents", "sub"), { recursive: true });
    fs.mkdirSync(path.join(trellisDir, "tasks", "01-01-a"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(trellisDir, "spec", "backend"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(trellisDir, "pkg", "__pycache__"), {
      recursive: true,
    });

    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });

    const defaultLocalPaths = [
      ".trellis/.developer",
      ".trellis/hooks.local.json",
      ".trellis/.current-task",
      ".trellis/.runtime/drop.json",
      ".trellis/.runtime/sub/deep/drop.json",
      ".trellis/.agents/drop.md",
      ".trellis/scratch.tmp",
      ".trellis/pkg/__pycache__/mod.pyc",
    ];
    const trackedPaths = [
      ".trellis/workflow.md",
      ".trellis/config.yaml",
      ".trellis/tasks/01-01-a/prd.md",
      ".trellis/spec/backend/index.md",
    ];
    const negationPairs: { rule: string; path: string; insideDir?: string }[] = [
      { rule: "!hooks.local.json", path: ".trellis/hooks.local.json" },
      { rule: "!.runtime/keep.json", path: ".trellis/.runtime/keep.json" },
      {
        rule: "!.runtime/sub/deep/keep.json",
        path: ".trellis/.runtime/sub/deep/keep.json",
      },
      { rule: "!.agents/sub/keep.md", path: ".trellis/.agents/sub/keep.md" },
      { rule: "!custom.tmp", path: ".trellis/custom.tmp" },
      { rule: "!**/*.keep", path: ".trellis/.runtime/sub/deep/file.keep" },
    ];
    const allPaths = [
      ...defaultLocalPaths,
      ...trackedPaths,
      ...negationPairs.map((p) => p.path),
    ];

    for (const rel of allPaths) {
      const full = path.join(repo, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "x\n");
    }

    const negRuleArb = fc.subarray(negationPairs, { minLength: 0 });
    const extraRuleArb = fc.subarray(
      ["# comment", "local.log", ".developer", "hooks.local.json", "*.tmp"],
      { minLength: 0 },
    );

    fc.assert(
      fc.property(
        negRuleArb,
        extraRuleArb,
        fc.boolean(),
        fc.constantFrom("\n", "\r\n"),
        (negs, extras, hasBom, eol) => {
          const userContent =
            (hasBom ? "\uFEFF" : "") +
            [...extras, ...negs.map((n) => n.rule)].join(eol) +
            eol;
          const giPath = path.join(trellisDir, ".gitignore");
          fs.writeFileSync(giPath, userContent, "utf8");
          const ignoredBefore = checkIgnoredBatch(repo, allPaths);

          const merged = mergeTrellisGitignore(userContent);
          fs.writeFileSync(giPath, merged, "utf8");
          const ignoredAfter = checkIgnoredBatch(repo, allPaths);

          // 1. Tracked workflow files not ignored before must stay visible.
          for (const rel of trackedPaths) {
            if (!ignoredBefore.has(rel)) {
              expect(ignoredAfter.has(rel), `tracked ${rel} became ignored`).toBe(
                false,
              );
            }
          }

          // 2. Every user-negated path stays visible after merge.
          for (const n of negs) {
            expect(
              ignoredAfter.has(n.path),
              `negated ${n.path} (${n.rule}) became ignored`,
            ).toBe(false);
          }

          // 3. Default local-state files not overridden by a matching negation are ignored.
          const exemptedPaths = new Set(negs.map((n) => n.path));
          for (const rel of defaultLocalPaths) {
            if (exemptedPaths.has(rel)) continue;
            expect(
              ignoredAfter.has(rel),
              `default local state ${rel} should be ignored`,
            ).toBe(true);
          }
        },
      ),
      { seed: SEED + 1, numRuns: 30 },
    );
  });

  it("keeps linked worktree git status clean and sync idempotent under varied .gitignore rules", { timeout: 30_000 }, () => {
    const gitignoreModeArb = fc.constantFrom(
      "plain-dir",
      "negated-glob-trailing-slash",
      "root-files-and-dir",
    );

    const modes = fc.sample(gitignoreModeArb, { seed: SEED + 2, numRuns: 6 });
    modes.forEach((mode, idx) => {
      const mainRepo = path.join(tmpDir, `wt-main-${idx}`);
      const wtPath = path.join(tmpDir, `wt-link-${idx}`);
      fs.mkdirSync(path.join(mainRepo, ".claude", "skills", "trellis-demo"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(mainRepo, ".claude", "skills", "tracked-skill"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(mainRepo, ".trellis"), { recursive: true });

      fs.writeFileSync(
        path.join(mainRepo, ".claude", "skills", "tracked-skill", "SKILL.md"),
        "tracked\n",
      );
      fs.writeFileSync(
        path.join(mainRepo, ".claude", "skills", "trellis-demo", "SKILL.md"),
        `demo-${idx}\n`,
      );
      fs.writeFileSync(path.join(mainRepo, ".trellis", "workflow.md"), "wf\n");
      fs.writeFileSync(path.join(mainRepo, "AGENTS.md"), `agents-${idx}\n`);
      fs.writeFileSync(path.join(mainRepo, "CLAUDE.local.md"), `local-${idx}\n`);

      let gi = ".trellis/\n";
      if (mode === "plain-dir") {
        gi += ".claude/skills/trellis-demo/\n";
      } else if (mode === "negated-glob-trailing-slash") {
        gi += "!.claude/skills/**\n.claude/skills/trellis-*/\n";
      } else {
        gi += "!.claude/skills/**\n.claude/skills/trellis-*/\nAGENTS.md\nCLAUDE.local.md\n";
      }
      fs.writeFileSync(path.join(mainRepo, ".gitignore"), gi);

      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, { cwd, encoding: "utf-8" });
      git(mainRepo, "init", "-b", "main");
      git(mainRepo, "config", "user.email", "test@example.com");
      git(mainRepo, "config", "user.name", "Test");
      git(
        mainRepo,
        "add",
        ".gitignore",
        ".claude/skills/tracked-skill/SKILL.md",
      );
      if (mode !== "root-files-and-dir") {
        git(mainRepo, "add", "AGENTS.md");
      }
      git(mainRepo, "commit", "-m", "init");
      git(mainRepo, "worktree", "add", "-b", "feat/sync", wtPath, "main");

      const first = syncLinkedWorktreeCustomizations(mainRepo, {
        targetWorktree: wtPath,
      });
      expect(first.syncedWorktrees).toEqual([fs.realpathSync(wtPath)]);

      const status = git(wtPath, "status", "--porcelain").trim();
      expect(status, `mode=${mode} left dirty worktree`).toBe("");

      // Synced ignored files must be readable with identical contents.
      expect(
        fs.readFileSync(
          path.join(wtPath, ".claude", "skills", "trellis-demo", "SKILL.md"),
          "utf-8",
        ),
      ).toBe(`demo-${idx}\n`);
      expect(
        fs.readFileSync(path.join(wtPath, ".trellis", "workflow.md"), "utf-8"),
      ).toBe("wf\n");
      if (mode === "root-files-and-dir") {
        expect(fs.readFileSync(path.join(wtPath, "AGENTS.md"), "utf-8")).toBe(
          `agents-${idx}\n`,
        );
        expect(
          fs.readFileSync(path.join(wtPath, "CLAUDE.local.md"), "utf-8"),
        ).toBe(`local-${idx}\n`);
      }

      // Tracked skill file in worktree remains untouched.
      expect(
        fs
          .lstatSync(
            path.join(wtPath, ".claude", "skills", "tracked-skill", "SKILL.md"),
          )
          .isSymbolicLink(),
      ).toBe(false);

      // Second sync is idempotent.
      const second = syncLinkedWorktreeCustomizations(mainRepo, {
        targetWorktree: wtPath,
      });
      expect(second.createdSymlinks).toEqual([]);
      expect(git(wtPath, "status", "--porcelain").trim()).toBe("");
    });
  });
});
