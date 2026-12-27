/**
 * Integration tests for `task.py validate` on parent umbrella tasks.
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
        priority: "P2",
        creator: "tester",
        assignee: "tester",
        createdAt: "2026-12-27",
        children: [],
        parent: null,
        ...overrides,
      },
      null,
      2,
    ) + "\n",
    "utf-8",
  );
  fs.writeFileSync(path.join(dir, "implement.jsonl"), "", "utf-8");
  fs.writeFileSync(path.join(dir, "check.jsonl"), "", "utf-8");
  return rel;
}

function runValidate(repo: string, taskRel: string) {
  return spawnSync("python3", [".trellis/scripts/task.py", "validate", taskRel], {
    cwd: repo,
    encoding: "utf-8",
    env: { ...process.env, PYTHONIOENCODING: "utf-8", TRELLIS_DEVELOPER: "tester" },
  });
}

describe.skipIf(!hasPython())("task.py validate parent umbrella manifests", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-validate-parent-"));
    setupRepo(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("allows empty manifests for a parent task with non-empty children", () => {
    const parentRel = seedTask(tmp, "12-27-epic", {
      children: ["12-27-child-a"],
    });
    const res = runValidate(tmp, parentRel);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain(
      "implement.jsonl: ✓ (0 entries — empty manifest allowed for parent task with children)",
    );
    expect(res.stdout).toContain(
      "check.jsonl: ✓ (0 entries — empty manifest allowed for parent task with children)",
    );
  });

  it("still rejects empty manifests for leaf tasks and whitespace-only children lists", () => {
    const leafRel = seedTask(tmp, "12-27-leaf", { children: [] });
    const leafRes = runValidate(tmp, leafRel);
    expect(leafRes.status).toBe(1);
    expect(leafRes.stdout).toContain("0 curated entries");

    const blankChildRel = seedTask(tmp, "12-27-blank-child", {
      children: ["", "   "],
    });
    const blankRes = runValidate(tmp, blankChildRel);
    expect(blankRes.status).toBe(1);
    expect(blankRes.stdout).toContain("0 curated entries");
  });

  it("still fails hard errors in non-empty rows of a parent task's jsonl", () => {
    const parentRel = seedTask(tmp, "12-27-epic-bad-rows", {
      children: ["12-27-child-a"],
    });
    const parentDir = path.join(tmp, parentRel);

    // 1. Malformed JSON
    fs.writeFileSync(path.join(parentDir, "implement.jsonl"), "{bad\n", "utf-8");
    let res = runValidate(tmp, parentRel);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("implement.jsonl:1: Invalid JSON");

    // 2. Placeholder _example row
    fs.writeFileSync(
      path.join(parentDir, "implement.jsonl"),
      '{"_example":"scaffolding"}\n',
      "utf-8",
    );
    res = runValidate(tmp, parentRel);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("Placeholder `_example` row");

    // 3. Missing file
    fs.writeFileSync(
      path.join(parentDir, "implement.jsonl"),
      JSON.stringify({ file: "does/not/exist.md", reason: "missing" }) + "\n",
      "utf-8",
    );
    res = runValidate(tmp, parentRel);
    expect(res.status).toBe(1);
    expect(res.stdout).toContain("File not found: does/not/exist.md");

    // 4. Path traversal
    fs.writeFileSync(
      path.join(parentDir, "implement.jsonl"),
      JSON.stringify({ file: "../outside.md", reason: "escape" }) + "\n",
      "utf-8",
    );
    res = runValidate(tmp, parentRel);
    expect(res.status).toBe(1);
  });
});
