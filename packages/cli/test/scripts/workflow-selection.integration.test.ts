import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getAllScripts } from "../../src/templates/trellis/index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const SHARED_HOOKS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/shared-hooks",
);

const PYTHON = process.platform === "win32" ? "python" : "python3";

function makeWorkflow(tag: string): string {
  return [
    `# ${tag} Workflow`,
    "",
    "## Phase Index",
    `- 2.1 Implement (${tag})`,
    `- 2.2a Expert code review (${tag})`,
    "",
    "[workflow-state:no_task]",
    `NO_TASK_${tag}`,
    "[/workflow-state:no_task]",
    "",
    "[workflow-state:planning]",
    `PLANNING_${tag}`,
    "[/workflow-state:planning]",
    "",
    "[workflow-state:in_progress]",
    `IN_PROGRESS_${tag}`,
    "[/workflow-state:in_progress]",
    "",
    "## Phase 1: Plan",
    "",
    "#### 1.0 Brainstorm",
    `Plan body for ${tag}`,
    "",
    "---",
    "",
    "## Phase 2: Execute",
    "",
    "#### 2.2a Expert code review",
    `Review body for ${tag}`,
    "",
    "---",
    "",
  ].join("\n");
}

function seedProject(root: string): void {
  const scriptsRoot = path.join(root, ".trellis", "scripts");
  for (const [rel, content] of getAllScripts()) {
    const dest = path.join(scriptsRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf-8");
  }
  fs.mkdirSync(path.join(root, ".trellis", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(root, ".trellis", "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".trellis", "workflow.md"),
    makeWorkflow("GLOBAL"),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "config.yaml"),
    'session_commit_message: "chore: record journal"\n',
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", ".developer"),
    "name=tester\n",
    "utf-8",
  );
  const hooksDir = path.join(root, ".agents", "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const file of ["session-start.py", "inject-workflow-state.py"]) {
    fs.copyFileSync(
      path.join(SHARED_HOOKS_DIR, file),
      path.join(hooksDir, file),
    );
  }
}

function runPy(
  cwd: string,
  scriptRel: string,
  args: string[] = [],
  opts: { input?: string; env?: Record<string, string> } = {},
) {
  return spawnSync(PYTHON, [path.join(cwd, scriptRel), ...args], {
    cwd,
    input: opts.input,
    encoding: "utf-8",
    env: {
      ...process.env,
      TRELLIS_CONTEXT_ID: "test_session_wf",
      ...opts.env,
    },
  });
}

describe("multi-workflow selection & hook integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-sel-"));
    seedProject(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces precedence: per-task pin > personal .developer > team config.yaml > global workflow.md", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "team-flow.md"),
      makeWorkflow("TEAM"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "personal-flow.md"),
      makeWorkflow("PERSONAL"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "task-flow.md"),
      makeWorkflow("TASK"),
      "utf-8",
    );

    // 4. Global fallback
    let res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("2.2a Expert code review (GLOBAL)");

    // 3. Team default via config.yaml
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: team-flow\n",
      "utf-8",
    );
    res = runPy(tmpDir, ".trellis/scripts/get_context.py", ["--mode", "phase"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("2.2a Expert code review (TEAM)");

    // 2. Personal override via .developer
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\nworkflow=personal-flow\n",
      "utf-8",
    );
    res = runPy(tmpDir, ".trellis/scripts/get_context.py", ["--mode", "phase"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("2.2a Expert code review (PERSONAL)");

    // 1. Per-task pin via task.py create --workflow
    const createRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "WF Pin Test",
      "--description",
      "Verify per-task workflow pin",
      "--slug",
      "wf-pin",
      "--workflow",
      "task-flow",
    ]);
    expect(createRes.status).toBe(0);

    res = runPy(tmpDir, ".trellis/scripts/get_context.py", ["--mode", "phase"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("2.2a Expert code review (TASK)");

    // Step lookup supports letter-suffixed substeps like 2.2a
    const stepRes = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
      "--step",
      "2.2a",
    ]);
    expect(stepRes.status).toBe(0);
    expect(stepRes.stdout).toContain("Review body for TASK");

    // Clearing the per-task pin falls back to personal override
    const clearRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow",
      "--clear",
    ]);
    expect(clearRes.status).toBe(0);
    expect(clearRes.stdout).toContain(".trellis/workflows/personal-flow.md");

    res = runPy(tmpDir, ".trellis/scripts/get_context.py", ["--mode", "phase"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("2.2a Expert code review (PERSONAL)");
  });

  it("Antigravity session-start and PreInvocation hooks inject the resolved variant workflow", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.md"),
      makeWorkflow("REVIEW_FIRST"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: review-first\n",
      "utf-8",
    );

    const agyPayload = JSON.stringify({
      hookEventName: "PreInvocation",
      conversationId: "conv-wf-test",
      workspacePaths: [tmpDir],
      initialNumSteps: 1,
      lastUserInput: "hello",
    });

    const startRes = runPy(tmpDir, ".agents/hooks/session-start.py", [], {
      input: JSON.stringify({
        workspacePaths: [tmpDir],
        conversationId: "conv-wf-test",
      }),
    });
    expect(startRes.status).toBe(0);
    expect(startRes.stdout).toContain("2.2a Expert code review (REVIEW_FIRST)");

    const turnRes = runPy(tmpDir, ".agents/hooks/inject-workflow-state.py", [], {
      input: agyPayload,
    });
    expect(turnRes.status).toBe(0);
    expect(turnRes.stdout).toContain("NO_TASK_REVIEW_FIRST");
  });
});
