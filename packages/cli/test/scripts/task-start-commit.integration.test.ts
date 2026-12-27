/**
 * Integration tests for `task.py start` recording and preserving `start_commit`.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function setupRepo(tmp: string): void {
  fs.mkdirSync(path.join(tmp, ".trellis", "scripts"), { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, path.join(tmp, ".trellis", "scripts"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(tmp, ".trellis", "config.yaml"),
    "session_auto_commit: false\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(tmp, ".trellis", ".developer"),
    "name=tester\n",
    "utf-8",
  );
}

function initGit(dir: string, { commit = true }: { commit?: boolean } = {}): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "tester@example.com"], {
    cwd: dir,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Tester"], {
    cwd: dir,
    stdio: "ignore",
  });
  if (commit) {
    fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf-8");
    execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  }
}

function gitHead(dir: string): string {
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf-8",
  }).trim();
}

function seedTask(
  repo: string,
  name: string,
  overrides: Record<string, unknown> = {},
): string {
  const rel = `.trellis/tasks/${name}`;
  const dir = path.join(repo, rel);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "prd.md"), `${name}\n`, "utf-8");
  fs.writeFileSync(
    path.join(dir, "task.json"),
    JSON.stringify(
      {
        id: name,
        name,
        title: name,
        description: "test task",
        status: "planning",
        dev_type: null,
        scope: null,
        package: null,
        priority: "P2",
        creator: "tester",
        assignee: "tester",
        createdAt: "2026-12-27",
        completedAt: null,
        branch: null,
        base_branch: "main",
        worktree_path: null,
        commit: null,
        pr_url: null,
        subtasks: [],
        children: [],
        parent: null,
        relatedFiles: [],
        notes: "",
        meta: {},
        ...overrides,
      },
      null,
      2,
    ) + "\n",
    "utf-8",
  );
  return rel;
}

function runTask(
  cwd: string,
  sessionId: string | null,
  ...args: string[]
) {
  const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !/(SESSION_?ID|CONVERSATION_?ID|TRANSCRIPT_?PATH|THREAD_ID|TRELLIS_CONTEXT_ID)$/i.test(
          key,
        ),
    ),
  );
  cleanEnv.PYTHONIOENCODING = "utf-8";
  cleanEnv.TRELLIS_DEVELOPER = "tester";
  if (sessionId !== null) {
    cleanEnv.TRELLIS_CONTEXT_ID = sessionId;
  }
  return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
    cwd,
    encoding: "utf-8",
    env: cleanEnv,
  });
}

function readTaskJson(repo: string, taskRel: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(repo, taskRel, "task.json"), "utf-8"),
  ) as Record<string, unknown>;
}

describe.skipIf(!hasPython())("task.py start start_commit recording", () => {
  let tmp: string;
  let extraTmpDirs: string[];

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-start-commit-"));
    extraTmpDirs = [];
    setupRepo(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const dir of extraTmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records start_commit on first start and preserves it across subsequent starts", () => {
    initGit(tmp);
    execFileSync("git", ["checkout", "-q", "-b", "feat/sc-test"], { cwd: tmp });
    const firstSha = gitHead(tmp);
    const taskRel = seedTask(tmp, "12-27-sc-test");

    const firstStart = runTask(tmp, "sess-1", "start", taskRel);
    expect(firstStart.status, firstStart.stderr).toBe(0);
    expect(firstStart.stdout).toContain(
      `Start commit recorded: ${firstSha.slice(0, 10)}`,
    );
    expect(readTaskJson(tmp, taskRel)).toMatchObject({
      status: "in_progress",
      branch: "feat/sc-test",
      start_commit: firstSha,
    });

    // Advance HEAD to a new commit and re-run `task.py start`.
    fs.writeFileSync(path.join(tmp, "file2.txt"), "v2\n", "utf-8");
    execFileSync("git", ["add", "file2.txt"], { cwd: tmp });
    execFileSync("git", ["commit", "-m", "second"], { cwd: tmp });
    const secondSha = gitHead(tmp);
    expect(secondSha).not.toBe(firstSha);

    const secondStart = runTask(tmp, "sess-1", "start", taskRel);
    expect(secondStart.status, secondStart.stderr).toBe(0);
    expect(secondStart.stdout).not.toContain("Start commit recorded");
    expect(readTaskJson(tmp, taskRel).start_commit).toBe(firstSha);
  });

  it("records start_commit from task.json.worktree_path when present", () => {
    initGit(tmp);
    const mainSha = gitHead(tmp);

    const wtDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wt-sc-"));
    fs.rmSync(wtDir, { recursive: true, force: true });
    extraTmpDirs.push(wtDir);

    execFileSync(
      "git",
      ["worktree", "add", "-b", "feat/wt-sc", wtDir, "HEAD"],
      { cwd: tmp, stdio: "ignore" },
    );
    fs.writeFileSync(path.join(wtDir, "wt-only.txt"), "wt\n", "utf-8");
    execFileSync("git", ["add", "wt-only.txt"], { cwd: wtDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "wt commit"], {
      cwd: wtDir,
      stdio: "ignore",
    });
    const wtSha = gitHead(wtDir);
    expect(wtSha).not.toBe(mainSha);

    const taskRel = seedTask(tmp, "12-27-wt-task", { worktree_path: wtDir });
    const res = runTask(tmp, "sess-wt", "start", taskRel);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`Start commit recorded: ${wtSha.slice(0, 10)}`);
    expect(readTaskJson(tmp, taskRel)).toMatchObject({
      branch: "feat/wt-sc",
      start_commit: wtSha,
    });
  });

  it("handles unborn branch and non-git directories without failing", () => {
    // Non-git directory
    const nonGitTask = seedTask(tmp, "12-27-nongit");
    const nonGitRes = runTask(tmp, "sess-ng", "start", nonGitTask);
    expect(nonGitRes.status, nonGitRes.stderr).toBe(0);
    expect(nonGitRes.stdout).not.toContain("Start commit recorded");
    expect("start_commit" in readTaskJson(tmp, nonGitTask)).toBe(false);

    // Unborn branch (git init without commits)
    initGit(tmp, { commit: false });
    const unbornTask = seedTask(tmp, "12-27-unborn");
    const unbornRes = runTask(tmp, "sess-ub", "start", unbornTask);
    expect(unbornRes.status, unbornRes.stderr).toBe(0);
    expect(unbornRes.stdout).not.toContain("Start commit recorded");
    expect("start_commit" in readTaskJson(tmp, unbornTask)).toBe(false);
  });

  it("records start_commit in degraded mode (no session identity)", () => {
    initGit(tmp);
    const sha = gitHead(tmp);
    const taskRel = seedTask(tmp, "12-27-degraded");

    const res = runTask(tmp, null, "start", taskRel);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(
      `Start commit recorded: ${sha.slice(0, 10)} (degraded)`,
    );
    expect(readTaskJson(tmp, taskRel).start_commit).toBe(sha);
  });
});
