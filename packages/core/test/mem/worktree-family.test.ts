import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let fakeHome = "";

vi.mock("node:os", async () => {
  const actual = await vi.importActual<typeof import("node:os")>("node:os");
  return {
    ...actual,
    homedir: () => fakeHome || actual.homedir(),
  };
});

function git(cwd: string, args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

describe("mem linked git worktree family scoping", () => {
  let tmpRoot: string;
  let mainRepo: string;
  let wtA: string;
  let wtB: string;
  let otherRepo: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-mem-wt-"));
    fakeHome = path.join(tmpRoot, "home");
    fs.mkdirSync(fakeHome, { recursive: true });

    mainRepo = path.join(tmpRoot, "main-repo");
    wtA = path.join(tmpRoot, "worktrees", "feat-a");
    wtB = path.join(tmpRoot, "worktrees", "feat-b");
    otherRepo = path.join(tmpRoot, "other-repo");

    fs.mkdirSync(mainRepo, { recursive: true });
    fs.mkdirSync(path.dirname(wtA), { recursive: true });
    fs.mkdirSync(otherRepo, { recursive: true });

    git(mainRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(mainRepo, "README.md"), "# main\n", "utf8");
    fs.mkdirSync(path.join(mainRepo, "pkg-a"), { recursive: true });
    fs.mkdirSync(path.join(mainRepo, "pkg-b"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "pkg-a", "a.txt"), "a\n", "utf8");
    fs.writeFileSync(path.join(mainRepo, "pkg-b", "b.txt"), "b\n", "utf8");
    git(mainRepo, ["add", "."]);
    git(mainRepo, ["commit", "-m", "init"]);

    git(mainRepo, ["worktree", "add", "-b", "feat-a", wtA]);
    git(mainRepo, ["worktree", "add", "-b", "feat-b", wtB]);

    git(otherRepo, ["init", "-b", "main"]);
    fs.writeFileSync(path.join(otherRepo, "README.md"), "# other\n", "utf8");
    git(otherRepo, ["add", "."]);
    git(otherRepo, ["commit", "-m", "init"]);
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.resetModules();
  });

  it("resolveGitWorktreeFamily returns main repo and all linked worktrees without subprocesses", async () => {
    const { resolveGitWorktreeFamily } = await import(
      "../../src/mem/internal/paths.js"
    );

    const familyFromWtA = resolveGitWorktreeFamily(wtA);
    expect(familyFromWtA).toContain(fs.realpathSync(mainRepo));
    expect(familyFromWtA).toContain(fs.realpathSync(wtA));
    expect(familyFromWtA).toContain(fs.realpathSync(wtB));
    expect(familyFromWtA).not.toContain(fs.realpathSync(otherRepo));

    const familyFromMain = resolveGitWorktreeFamily(mainRepo);
    expect(familyFromMain).toContain(fs.realpathSync(mainRepo));
    expect(familyFromMain).toContain(fs.realpathSync(wtA));
    expect(familyFromMain).toContain(fs.realpathSync(wtB));
  });

  it("sameProject matches sessions across linked worktrees while preserving subdirectory scoping", async () => {
    const { sameProject } = await import("../../src/mem/filter.js");

    expect(sameProject(mainRepo, wtA)).toBe(true);
    expect(sameProject(wtB, wtA)).toBe(true);
    expect(sameProject(path.join(mainRepo, "pkg-a"), wtA)).toBe(true);
    expect(sameProject(otherRepo, wtA)).toBe(false);

    // Subdirectory scoping must NOT widen to sibling subdirectories.
    expect(
      sameProject(path.join(mainRepo, "pkg-a"), path.join(wtA, "pkg-a")),
    ).toBe(true);
    expect(
      sameProject(path.join(mainRepo, "pkg-b"), path.join(wtA, "pkg-a")),
    ).toBe(false);
  });

  it("claude and pi adapters find main-repo and sibling-worktree sessions when scoped to a linked worktree", async () => {
    const { claudeProjectDirFromCwd, piProjectDirFromCwd } = await import(
      "../../src/mem/internal/paths.js"
    );
    const { claudeListSessions } = await import(
      "../../src/mem/adapters/claude.js"
    );
    const { piListSessions } = await import("../../src/mem/adapters/pi.js");

    const mainReal = fs.realpathSync(mainRepo);
    const wtBReal = fs.realpathSync(wtB);

    // Seed a Claude session in mainRepo and another in wtB
    const claudeMainDir = claudeProjectDirFromCwd(mainReal);
    const claudeWtBDir = claudeProjectDirFromCwd(wtBReal);
    fs.mkdirSync(claudeMainDir, { recursive: true });
    fs.mkdirSync(claudeWtBDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeMainDir, "sess-main.jsonl"),
      JSON.stringify({
        type: "user",
        cwd: mainReal,
        timestamp: "2026-12-01T10:00:00Z",
        message: { role: "user", content: "MyHealth main session" },
      }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(claudeWtBDir, "sess-wtb.jsonl"),
      JSON.stringify({
        type: "user",
        cwd: wtBReal,
        timestamp: "2026-12-01T11:00:00Z",
        message: { role: "user", content: "MyHealth wtB session" },
      }) + "\n",
      "utf8",
    );

    const claudeHits = claudeListSessions({
      platform: "claude",
      cwd: wtA,
      limit: 20,
    });
    expect(claudeHits.map((s) => s.id).sort()).toEqual([
      "sess-main",
      "sess-wtb",
    ]);

    // Seed a Pi session in mainRepo
    const piMainDir = piProjectDirFromCwd(mainReal);
    fs.mkdirSync(piMainDir, { recursive: true });
    fs.writeFileSync(
      path.join(piMainDir, "2026-12-01_pi-main.jsonl"),
      [
        JSON.stringify({
          type: "session",
          id: "pi-main",
          cwd: mainReal,
          timestamp: "2026-12-01T10:00:00Z",
        }),
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-01T10:05:00Z",
          message: { role: "user", content: "MyHealth pi session" },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const piHits = piListSessions({
      platform: "pi",
      cwd: wtA,
      limit: 20,
    });
    expect(piHits.map((s) => s.id)).toEqual(["pi-main"]);
  });
});
