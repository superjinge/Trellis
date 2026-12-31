/**
 * Integration & unit tests for Trellis Python workflow runtime guardrails:
 * - common/workflow_check.py (W01-W06, W08, frontmatter capabilities, cache)
 * - common/workflow_phase.py (frontmatter stripping, arbitrary ## Phase Index end, internal --- in get_step)
 * - common/workflow_selection.py (loud selection warnings, active capabilities)
 * - common/active_task.py (shell ticket bridge for `task.py workflow`)
 * - task.py workflow-check & fail-closed gates & capability-driven start/archive exemptions
 * - get_context.py --workflow preview, platform auto-inference, loud health diagnostics
 * - gitignored .trellis/ safety & linked-worktree branch hint across archive -> add_session
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { getAllScripts, workflowMdTemplate } from "../src/templates/trellis/index.js";

const PYTHON = process.platform === "win32" ? "python" : "python3";

function makeValidWorkflow(
  tag: string,
  opts: {
    frontmatter?: string;
    phase1Heading?: string;
    includeInlineStates?: boolean;
    extraStateBody?: string;
    step21Body?: string;
    extraPhaseIndexLines?: string[];
    continuationBlock?: string | null;
  } = {},
): string {
  const includeInline = opts.includeInlineStates ?? true;
  const phase1Heading = opts.phase1Heading ?? "## Phase 1: Plan";
  const step21Body =
    opts.step21Body ??
    [
      "[Claude Code, Cursor, Antigravity, codex-sub-agent, ZCode, Snow]",
      `Dispatch subagent for ${tag}.`,
      "[/Claude Code, Cursor, Antigravity, codex-sub-agent, ZCode, Snow]",
      "",
      "[codex-inline, Kilo, Devin, DeepSeek Harness]",
      `Inline implement for ${tag}.`,
      "[/codex-inline, Kilo, Devin, DeepSeek Harness]",
    ].join("\n");

  const continuation =
    opts.continuationBlock === undefined
      ? [
          "[trellis-continuation]",
          `CONT_${tag}: route by task.json.status -> 1.1 or 2.1.`,
          "[Antigravity]",
          `AGY_CONT_${tag}`,
          "[/Antigravity]",
          "[codex-sub-agent]",
          `CODEX_CONT_${tag}`,
          "[/codex-sub-agent]",
          "[/trellis-continuation]",
        ].join("\n")
      : opts.continuationBlock;

  const lines: string[] = [];
  if (opts.frontmatter) {
    lines.push("---", opts.frontmatter.trim(), "---", "");
  }
  lines.push(
    `# ${tag} Workflow`,
    "",
    "## Phase Index",
    "",
    "[workflow-state:no_task]",
    `NO_TASK_${tag}`,
    "[/workflow-state:no_task]",
    "",
    "[workflow-state:task_error]",
    `TASK_ERROR_${tag}`,
    "[/workflow-state:task_error]",
    "",
    "### Phase 1: Plan",
    `- 1.0 Create task (${tag})`,
    `- 1.1 Explore (${tag})`,
    "",
    "[workflow-state:planning]",
    opts.extraStateBody ?? `PLANNING_${tag}`,
    "[/workflow-state:planning]",
    "",
  );
  if (includeInline) {
    lines.push(
      "[workflow-state:planning-inline]",
      `PLANNING_INLINE_${tag}`,
      "[/workflow-state:planning-inline]",
      "",
    );
  }
  lines.push(
    "### Phase 2: Execute",
    `- 2.1 Implement (${tag})`,
    `- 2.2a Verify (${tag})`,
    "",
    "[workflow-state:in_progress]",
    `IN_PROGRESS_${tag}`,
    "[/workflow-state:in_progress]",
    "",
  );
  if (includeInline) {
    lines.push(
      "[workflow-state:in_progress-inline]",
      `IN_PROGRESS_INLINE_${tag}`,
      "[/workflow-state:in_progress-inline]",
      "",
    );
  }
  if (opts.extraPhaseIndexLines?.length) {
    lines.push(...opts.extraPhaseIndexLines, "");
  }
  if (continuation !== null) {
    lines.push(continuation, "");
  }
  lines.push(
    phase1Heading,
    "",
    "#### 1.0 Create task",
    `Create task instructions for ${tag}.`,
    "",
    "#### 1.1 Explore",
    `Explore instructions for ${tag}.`,
    "",
    "---",
    "",
    "## Phase 2: Execute",
    "",
    "#### 2.1 Implement",
    step21Body,
    "",
    "#### 2.2a Verify",
    `First part of verify for ${tag}.`,
    "",
    "---",
    "",
    `Second part after divider for ${tag}.`,
    "",
    "---",
    "",
    "### Trailing Subsection",
    "Must not be swallowed by 2.2a.",
    "",
  );
  return lines.join("\n");
}

function makeMinimalVerifyWorkflow(tag = "VERIFY"): string {
  return makeValidWorkflow(tag, {
    frontmatter: [
      "require_context_manifests: false",
      "require_branch_on_archive: false",
      "subagents: false",
    ].join("\n"),
    phase1Heading: "## Phase 1: Triage & Verify",
    includeInlineStates: false,
    step21Body: `Run direct verification checks for ${tag}.`,
    extraPhaseIndexLines: [
      "### Rules",
      "Skip 1.3 / 2.2b / 3.4 in verify-only mode (prose mention must not trip W05).",
    ],
  });
}

function seedProject(root: string, workflowContent?: string): void {
  const scriptsRoot = path.join(root, ".trellis", "scripts");
  for (const [rel, content] of getAllScripts()) {
    const dest = path.join(scriptsRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf-8");
  }
  fs.mkdirSync(path.join(root, ".trellis", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(root, ".trellis", "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, ".trellis", "workspace", "tester"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, ".trellis", "workspace", "tester", "journal-1.md"),
    "# Journal - tester (Part 1)\n\n---\n\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "workspace", "tester", "index.md"),
    [
      "# Workspace Index - tester",
      "",
      "- **Total Sessions**: 0",
      "",
      "<!-- @@@auto:current-status -->",
      "- **Active File**: `journal-1.md`",
      "- **Total Sessions**: 0",
      "<!-- @@@/auto:current-status -->",
      "",
      "<!-- @@@auto:active-file -->",
      "| File | Lines | Status |",
      "|---|---|---|",
      "| `journal-1.md` | ~4 | Active |",
      "<!-- @@@/auto:active-file -->",
      "",
      "<!-- @@@auto:session-history -->",
      "| Session | Date | Title | Commits |",
      "|---|---|---|---|",
      "<!-- @@@/auto:session-history -->",
      "",
    ].join("\n"),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "workflow.md"),
    workflowContent ?? makeValidWorkflow("GLOBAL"),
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
}

const STRIPPED_PLATFORM_ENVS = [
  "TRELLIS_CONTEXT_ID",
  "TRELLIS_PLATFORM",
  "ANTIGRAVITY_PROJECT_DIR",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_PROJECT_DIR",
  "CODEX_THREAD_ID",
  "CURSOR_PROJECT_DIR",
  "CURSOR_CONVERSATION_ID",
  "CURSOR_CONVERSATIONID",
  "CURSOR_TRANSCRIPT_PATH",
  "CODEBUDDY_PROJECT_DIR",
  "FACTORY_PROJECT_DIR",
  "GEMINI_PROJECT_DIR",
  "GEMINI_SESSION_ID",
  "QODER_PROJECT_DIR",
  "QODER_SESSION_ID",
  "KIRO_PROJECT_DIR",
  "KIRO_SESSION_ID",
  "COPILOT_PROJECT_DIR",
  "COPILOT_SESSION_ID",
  "COPILOT_SESSIONID",
  "TRAE_PROJECT_DIR",
  "ZCODE_PROJECT_DIR",
  "DSH_SESSION_ID",
  "SNOW_SESSION_ID",
];

const STRIPPED_PLATFORM_ENV_SET = new Set(STRIPPED_PLATFORM_ENVS);

function cleanEnv(
  extra: Record<string, string | undefined> = {},
  includeDefaultContext = true,
): NodeJS.ProcessEnv {
  const entries = Object.entries(process.env).filter(
    ([key]) => !STRIPPED_PLATFORM_ENV_SET.has(key),
  );
  const env: NodeJS.ProcessEnv = Object.fromEntries(entries);
  if (includeDefaultContext) {
    env.TRELLIS_CONTEXT_ID = "test_session_guard";
  }
  const merged = Object.entries(env).filter(
    ([key]) => !(key in extra) || extra[key] !== undefined,
  );
  const out: NodeJS.ProcessEnv = Object.fromEntries(merged);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function runPy(
  cwd: string,
  scriptRel: string,
  args: string[] = [],
  opts: {
    env?: Record<string, string | undefined>;
    clearContext?: boolean;
  } = {},
) {
  return spawnSync(PYTHON, [path.join(cwd, scriptRel), ...args], {
    cwd,
    encoding: "utf-8",
    env: cleanEnv(opts.env, !opts.clearContext),
  });
}

describe("workflow runtime guardrails (Python)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-guard-"));
    seedProject(tmpDir);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("validates bundled native workflow.md cleanly with zero errors across installed platforms", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      workflowMdTemplate,
      "utf-8",
    );
    for (const dir of [".claude", ".cursor", ".agent", ".codex", ".zcode", ".snow"]) {
      fs.mkdirSync(path.join(tmpDir, dir), { recursive: true });
    }

    const res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "--json",
      "--strict",
    ]);
    expect(res.status, res.stderr || res.stdout).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      errors: unknown[];
      warnings: unknown[];
      capabilities: Record<string, boolean>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.capabilities).toEqual({
      require_context_manifests: true,
      require_branch_on_archive: true,
      subagents: true,
    });
  });

  it("enforces W01-W06 & W08 rules accurately via task.py workflow-check", () => {
    // W01: illegal dotted filename inside .trellis/workflows/
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.custom.md"),
      makeValidWorkflow("DOT"),
      "utf-8",
    );
    const allRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "--all",
      "--json",
    ]);
    expect(allRes.status).toBe(1);
    const allJson = JSON.parse(allRes.stdout) as {
      ok: boolean;
      results: { file: string; errors: { code: string }[] }[];
    };
    const dotResult = allJson.results.find((r) =>
      r.file.endsWith("review-first.custom.md"),
    );
    expect(dotResult?.errors.some((e) => e.code === "W01")).toBe(true);

    // W02: missing subsequent ## heading
    const noNextH2 = path.join(tmpDir, ".trellis", "workflows", "no-h2.md");
    fs.writeFileSync(noNextH2, "# Bad\n\n## Phase Index\n- 1.0 Foo\n", "utf-8");
    const w02Res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "no-h2",
      "--json",
    ]);
    expect(w02Res.status).toBe(1);
    expect(
      (JSON.parse(w02Res.stdout) as { errors: { code: string }[] }).errors.some(
        (e) => e.code === "W02",
      ),
    ).toBe(true);

    // W03 & W08: mismatched state tag + >1000 warn / >2000 error
    const warnWf = path.join(tmpDir, ".trellis", "workflows", "warn-len.md");
    fs.writeFileSync(
      warnWf,
      makeValidWorkflow("WARN", { extraStateBody: "A".repeat(1200) }),
      "utf-8",
    );
    const warnDefault = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "warn-len",
      "--json",
    ]);
    expect(warnDefault.status).toBe(0);
    expect(
      (
        JSON.parse(warnDefault.stdout) as { warnings: { code: string }[] }
      ).warnings.some((w) => w.code === "W08"),
    ).toBe(true);
    const warnStrict = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "warn-len",
      "--strict",
    ]);
    expect(warnStrict.status).toBe(1);

    const errWf = path.join(tmpDir, ".trellis", "workflows", "err-len.md");
    fs.writeFileSync(
      errWf,
      makeValidWorkflow("ERR", { extraStateBody: "B".repeat(2100) }),
      "utf-8",
    );
    const errRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "err-len",
      "--json",
    ]);
    expect(errRes.status).toBe(1);
    expect(
      (JSON.parse(errRes.stdout) as { errors: { code: string }[] }).errors.some(
        (e) => e.code === "W08",
      ),
    ).toBe(true);

    // W04: missing [trellis-continuation]
    const noCont = path.join(tmpDir, ".trellis", "workflows", "no-cont.md");
    fs.writeFileSync(
      noCont,
      makeValidWorkflow("NOCONT", { continuationBlock: null }),
      "utf-8",
    );
    const w04Res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "no-cont",
      "--json",
    ]);
    expect(w04Res.status).toBe(1);
    expect(
      (JSON.parse(w04Res.stdout) as { errors: { code: string }[] }).errors.some(
        (e) => e.code === "W04",
      ),
    ).toBe(true);

    // W05: declared step missing in body
    const missingBody = makeValidWorkflow("W05").replace(
      "#### 1.1 Explore\nExplore instructions for W05.",
      "",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "bad-w05.md"),
      missingBody,
      "utf-8",
    );
    const w05Res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "bad-w05",
      "--json",
    ]);
    expect(w05Res.status).toBe(1);
    expect(
      (JSON.parse(w05Res.stdout) as { errors: { code: string }[] }).errors.some(
        (e) => e.code === "W05",
      ),
    ).toBe(true);

    // W06: installed platform (zcode/snow) missing from step 2.1 platform block
    fs.mkdirSync(path.join(tmpDir, ".zcode"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".snow"), { recursive: true });
    const missingZcode = makeValidWorkflow("W06", {
      step21Body: [
        "[Claude Code, Cursor, Antigravity, codex-sub-agent]",
        "Missing ZCode and Snow here.",
        "[/Claude Code, Cursor, Antigravity, codex-sub-agent]",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "bad-w06.md"),
      missingZcode,
      "utf-8",
    );
    const w06Res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "bad-w06",
      "--json",
    ]);
    expect(w06Res.status).toBe(1);
    const w06Errors = (
      JSON.parse(w06Res.stdout) as { errors: { code: string; message: string }[] }
    ).errors;
    expect(
      w06Errors.some((e) => e.code === "W06" && e.message.includes("zcode")),
    ).toBe(true);
    expect(
      w06Errors.some((e) => e.code === "W06" && e.message.includes("snow")),
    ).toBe(true);
  });

  it("supports minimal verify-only frontmatter workflow without false positives", () => {
    const verifyPath = path.join(
      tmpDir,
      ".trellis",
      "workflows",
      "verify-only.md",
    );
    fs.writeFileSync(verifyPath, makeMinimalVerifyWorkflow("VERIFY"), "utf-8");

    const checkRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "verify-only",
      "--strict",
      "--json",
    ]);
    expect(checkRes.status, checkRes.stdout + checkRes.stderr).toBe(0);
    const parsed = JSON.parse(checkRes.stdout) as {
      ok: boolean;
      capabilities: Record<string, boolean>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.capabilities).toEqual({
      require_context_manifests: false,
      require_branch_on_archive: false,
      subagents: false,
    });

    // Phase Index stops cleanly at arbitrary `## Phase 1: Triage & Verify` (not hardcoded `## Phase 1: Plan`)
    const phaseRes = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
      "--workflow",
      "verify-only",
    ]);
    expect(phaseRes.status).toBe(0);
    expect(phaseRes.stdout).toContain("## Phase Index");
    expect(phaseRes.stdout).not.toContain("require_context_manifests");
    expect(phaseRes.stdout).not.toContain("#### 1.0 Create task");

    // get_step preserves internal `---` horizontal rules and stops before `### Trailing Subsection`
    const stepRes = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
      "--step",
      "2.2a",
      "--workflow",
      "verify-only",
    ]);
    expect(stepRes.status).toBe(0);
    expect(stepRes.stdout).toContain("First part of verify for VERIFY.");
    expect(stepRes.stdout).toContain("Second part after divider for VERIFY.");
    expect(stepRes.stdout).not.toContain("Trailing Subsection");
    expect(stepRes.stdout.trimEnd().endsWith("---")).toBe(false);
  });

  it("fails closed on broken workflow in task.py create --workflow, workflow, and start", () => {
    const brokenPath = path.join(
      tmpDir,
      ".trellis",
      "workflows",
      "broken-wf.md",
    );
    fs.writeFileSync(
      brokenPath,
      makeValidWorkflow("BROKEN", { continuationBlock: null }),
      "utf-8",
    );

    // 1. task.py create --workflow broken-wf -> exit 1, no task dir created
    const createBad = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "Bad WF Task",
      "--description",
      "Should be rejected",
      "--slug",
      "bad-wf-task",
      "--workflow",
      "broken-wf",
    ]);
    expect(createBad.status).toBe(1);
    expect(createBad.stderr).toContain("W04");
    expect(
      fs
        .readdirSync(path.join(tmpDir, ".trellis", "tasks"))
        .some((d) => d.includes("bad-wf-task")),
    ).toBe(false);

    // 2. Create normal task, then task.py workflow broken-wf -> exit 1
    const createOk = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "Good Task",
      "--description",
      "Valid task",
      "--slug",
      "good-task",
    ]);
    expect(createOk.status).toBe(0);

    const bindBad = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow",
      "broken-wf",
    ]);
    expect(bindBad.status).toBe(1);
    expect(bindBad.stderr).toContain("W04");

    // 3. Hand-pin broken-wf in task.json, then task.py start -> exit 1
    const taskDir = path.join(tmpDir, createOk.stdout.trim());
    const taskJsonPath = path.join(taskDir, "task.json");
    const taskJson = JSON.parse(
      fs.readFileSync(taskJsonPath, "utf-8"),
    ) as Record<string, unknown>;
    taskJson.workflow = "broken-wf";
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskJson, null, 2));

    const startBad = runPy(tmpDir, ".trellis/scripts/task.py", [
      "start",
      createOk.stdout.trim(),
    ]);
    expect(startBad.status).toBe(1);
    expect(startBad.stderr).toContain("W04");
  });

  it("exempts empty jsonl on start and branch validation on archive via frontmatter capabilities", () => {
    // Initialize git repo with remote so archive would normally require `branch`
    execFileSync("git", ["init"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
    execFileSync("git", ["remote", "add", "origin", "https://example.com/repo.git"], {
      cwd: tmpDir,
    });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Test\n");
    execFileSync("git", ["add", "README.md"], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir });

    // Create `.claude` so task.py create seeds empty implement.jsonl / check.jsonl
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "verify-only.md"),
      makeMinimalVerifyWorkflow("VERIFY"),
      "utf-8",
    );

    const createRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "Verify Only Run",
      "--description",
      "No code edits",
      "--slug",
      "verify-run",
      "--workflow",
      "verify-only",
    ]);
    expect(createRes.status, createRes.stderr).toBe(0);
    const taskRel = createRes.stdout.trim();
    const taskDir = path.join(tmpDir, taskRel);
    expect(fs.existsSync(path.join(taskDir, "implement.jsonl"))).toBe(true);

    // Start succeeds WITHOUT --allow-empty-context despite empty jsonl
    const startRes = runPy(tmpDir, ".trellis/scripts/task.py", ["start", taskRel]);
    expect(startRes.status, startRes.stderr + startRes.stdout).toBe(0);

    // Archive succeeds WITHOUT --skip-branch-validation even when branch == base_branch
    const archiveRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "archive",
      "verify-run",
      "--no-commit",
    ]);
    expect(archiveRes.status, archiveRes.stderr + archiveRes.stdout).toBe(0);
  }, 30_000);

  it("previews workflows via get_context.py --workflow, infers platform, and emits loud health/config alerts", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "custom-prev.md"),
      makeValidWorkflow("PREVIEW"),
      "utf-8",
    );

    // --workflow preview works without active task or config change
    const contRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation", "--workflow", "custom-prev"],
      { env: { ANTIGRAVITY_AGENT: "1" } },
    );
    expect(contRes.status).toBe(0);
    expect(contRes.stdout).toContain("CONT_PREVIEW");
    expect(contRes.stdout).toContain("AGY_CONT_PREVIEW");
    expect(contRes.stdout).not.toContain("CODEX_CONT_PREVIEW");

    // Explicit --platform still overrides inferred env
    const explicitRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation", "--workflow", "custom-prev", "--platform", "codex"],
      { env: { ANTIGRAVITY_AGENT: "1" } },
    );
    expect(explicitRes.status).toBe(0);
    expect(explicitRes.stdout).toContain("CODEX_CONT_PREVIEW");
    expect(explicitRes.stdout).not.toContain("AGY_CONT_PREVIEW");

    // Missing config.yaml default_workflow surfaces loud [!WORKFLOW-CONFIG-ERROR]
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: does-not-exist\n",
      "utf-8",
    );
    const ctxText = runPy(tmpDir, ".trellis/scripts/get_context.py");
    expect(ctxText.status).toBe(0);
    expect(ctxText.stdout).toContain("[!WORKFLOW-CONFIG-ERROR]");
    expect(ctxText.stderr).toContain("does-not-exist");

    // Broken active workflow surfaces [!WORKFLOW-CONTRACT-ERROR] and writes cache
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: broken-active\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "broken-active.md"),
      makeValidWorkflow("BAD", { continuationBlock: null }),
      "utf-8",
    );
    const ctxBroken = runPy(tmpDir, ".trellis/scripts/get_context.py");
    expect(ctxBroken.status).toBe(0);
    expect(ctxBroken.stdout).toContain("[!WORKFLOW-CONTRACT-ERROR]");
    expect(
      fs.existsSync(
        path.join(tmpDir, ".trellis", ".runtime", "workflow-health.json"),
      ),
    ).toBe(true);
  });

  it("accepts task.py workflow in active_task shell-ticket bridge and fixes init-context hint", () => {
    const depRes = runPy(tmpDir, ".trellis/scripts/task.py", ["init-context"]);
    expect(depRes.status).toBe(2);
    expect(depRes.stderr).toContain("--step 1.1");
    expect(depRes.stderr).not.toMatch(/--step 1\b(?!\.)/);

    // Verify shell ticket for `task.py workflow` resolves session identity
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "alt-wf.md"),
      makeValidWorkflow("ALT"),
      "utf-8",
    );
    const createRes = runPy(
      tmpDir,
      ".trellis/scripts/task.py",
      [
        "create",
        "Ticket WF",
        "--description",
        "Check workflow shell ticket",
        "--slug",
        "ticket-wf",
      ],
      { env: { TRELLIS_CONTEXT_ID: "cursor_conv-wf-1" } },
    );
    expect(createRes.status).toBe(0);

    const ticketDir = path.join(tmpDir, ".trellis", ".runtime", "shell-tickets");
    fs.mkdirSync(ticketDir, { recursive: true });
    const now = Date.now() / 1000;
    fs.writeFileSync(
      path.join(ticketDir, "ticket-wf.json"),
      JSON.stringify({
        platform: "cursor",
        context_key: "cursor_conv-wf-1",
        cwd: tmpDir,
        command: "python3 ./.trellis/scripts/task.py workflow alt-wf",
        subcommands: [{ name: "workflow" }],
        created_at_epoch: now,
        expires_at_epoch: now + 30,
      }),
    );

    const wfRes = runPy(
      tmpDir,
      ".trellis/scripts/task.py",
      ["workflow", "alt-wf"],
      { clearContext: true },
    );
    expect(wfRes.status, wfRes.stderr + wfRes.stdout).toBe(0);
    expect(wfRes.stdout).toContain("Workflow set to: alt-wf");
  });

  it("handles gitignored .trellis/ cleanly on archive/add_session and preserves linked-worktree branch hint", () => {
    execFileSync("git", ["init"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Repo\n");
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), ".trellis/\n");
    execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: tmpDir });
    execFileSync("git", ["branch", "feat/linked-wt"], { cwd: tmpDir });

    const createRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "WT Archive Test",
      "--description",
      "Test gitignored trellis + linked worktree hint",
      "--slug",
      "wt-archive",
    ]);
    expect(createRes.status, createRes.stderr).toBe(0);
    const taskRel = createRes.stdout.trim();
    const taskJsonPath = path.join(tmpDir, taskRel, "task.json");
    const taskData = JSON.parse(
      fs.readFileSync(taskJsonPath, "utf-8"),
    ) as Record<string, unknown>;
    taskData.branch = "feat/linked-wt";
    taskData.worktree_path = tmpDir;
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskData, null, 2));

    // Archive succeeds with exit 0 even with .trellis/ gitignored, and prints branch hint
    const archRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "archive",
      "wt-archive",
    ]);
    expect(archRes.status, archRes.stderr + archRes.stdout).toBe(0);
    expect(archRes.stderr).toContain("--branch feat/linked-wt");

    // Subsequent add_session picks up the linked-worktree branch hint and exits 0 cleanly
    const sessRes = runPy(tmpDir, ".trellis/scripts/add_session.py", [
      "--title",
      "Wrapped WT task",
      "--summary",
      "Recorded after archive",
    ]);
    expect(sessRes.status, sessRes.stderr + sessRes.stdout).toBe(0);
    const journal = fs.readFileSync(
      path.join(tmpDir, ".trellis", "workspace", "tester", "journal-1.md"),
      "utf-8",
    );
    expect(journal).toContain("feat/linked-wt");

    // MR-4 consume-once: hint file must have been consumed and deleted, so a second
    // session on main must NOT inherit the old worktree branch.
    const sessRes2 = runPy(tmpDir, ".trellis/scripts/add_session.py", [
      "--title",
      "Unrelated main session",
      "--summary",
      "Must not reuse consumed branch hint",
    ]);
    expect(sessRes2.status, sessRes2.stderr + sessRes2.stdout).toBe(0);
    const journalAfter = fs.readFileSync(
      path.join(tmpDir, ".trellis", "workspace", "tester", "journal-1.md"),
      "utf-8",
    );
    const secondSection = journalAfter.split("## Session 2:")[1] ?? "";
    expect(secondSection).not.toContain("feat/linked-wt");
  });

  it("blocks path traversal in workflow-check <id>, resolves native to workflow.md, and enforces P1-4/P1-5 parity rules", () => {
    // P0-2: path traversal via positional <id> must be rejected
    const outsidePath = path.join(tmpDir, "outside.md");
    fs.writeFileSync(outsidePath, makeValidWorkflow("OUTSIDE"), "utf-8");
    const travRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "../../outside",
      "--json",
    ]);
    expect(travRes.status).toBe(1);
    expect(travRes.stdout).toContain("Invalid workflow id");

    // native always resolves to .trellis/workflow.md even if .trellis/workflows/native.md exists
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "native.md"),
      "# broken native shadow\n",
      "utf-8",
    );
    const nativeRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "native",
      "--json",
    ]);
    expect(nativeRes.status, nativeRes.stdout + nativeRes.stderr).toBe(0);
    const nativeJson = JSON.parse(nativeRes.stdout) as { file: string; ok: boolean };
    expect(nativeJson.file).toBe(".trellis/workflow.md");
    expect(nativeJson.ok).toBe(true);

    // <id> + --all are mutually exclusive
    const mutexRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "native",
      "--all",
      "--json",
    ]);
    expect(mutexRes.status).toBe(1);

    // W01: nested subdir under .trellis/workflows/ detected by --all
    fs.mkdirSync(path.join(tmpDir, ".trellis", "workflows", "sub"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "sub", "nested.md"),
      makeValidWorkflow("NESTED"),
      "utf-8",
    );
    const allRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "--all",
      "--json",
    ]);
    expect(allRes.status).toBe(1);
    const allJson = JSON.parse(allRes.stdout) as {
      results: { file: string; errors: { code: string }[] }[];
    };
    const nested = allJson.results.find((r) => r.file.endsWith("sub/nested.md"));
    expect(nested?.errors.some((e) => e.code === "W01")).toBe(true);

    // P1-4: W03 malformed [workflow-state] & trailing text (must NOT emit spurious W06),
    // W05 duplicate #### 1.0 & invalid 1A.1 / 1.1ab, inline HTML comments, W08 "warning"
    const malformedWf = `${makeValidWorkflow("MAL")}\n[workflow-state]\n[workflow-state:extra] trailing\n`;
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "malformed-state.md"),
      malformedWf,
      "utf-8",
    );
    const malRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "malformed-state",
      "--json",
    ]);
    expect(malRes.status).toBe(1);
    const malJson = JSON.parse(malRes.stdout) as { errors: { code: string }[] };
    expect(malJson.errors.some((e) => e.code === "W03")).toBe(true);
    expect(malJson.errors.some((e) => e.code === "W06")).toBe(false);

    const dupAndBadSteps = `${makeValidWorkflow("W05X")}\n#### 1.0 Duplicate\nDup body.\n#### 1A.1 Invalid\nBad body.\n#### 1.1ab Invalid\nBad2.\n`;
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "bad-steps.md"),
      dupAndBadSteps,
      "utf-8",
    );
    const badStepsRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "workflow-check",
      "bad-steps",
      "--json",
    ]);
    expect(badStepsRes.status).toBe(1);
    const badStepsJson = JSON.parse(badStepsRes.stdout) as {
      errors: { code: string; message: string }[];
    };
    expect(badStepsJson.errors.filter((e) => e.code === "W05").length).toBeGreaterThanOrEqual(3);

    // W08 severity must be "warning" (not "warn")
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "w08-sev.md"),
      makeValidWorkflow("W08S", { extraStateBody: "X".repeat(1200) }),
      "utf-8",
    );
    const w08Json = JSON.parse(
      runPy(tmpDir, ".trellis/scripts/task.py", ["workflow-check", "w08-sev", "--json"]).stdout,
    ) as { warnings: { code: string; severity: string }[] };
    expect(w08Json.warnings[0]?.severity).toBe("warning");

    // P1-5: filter_platform keeps literal [Claude Code] inside fenced code blocks,
    // and resolve_effective_platform handles "Codex" case-insensitively
    const fencedWf = makeValidWorkflow("FENCE", {
      step21Body: [
        "Example snippet:",
        "```markdown",
        "[Claude Code]",
        "LITERAL_FENCE_EXAMPLE",
        "[/Claude Code]",
        "```",
        "",
        "[codex-sub-agent]",
        "CODEX_REAL_STEP",
        "[/codex-sub-agent]",
      ].join("\n"),
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "fenced.md"),
      fencedWf,
      "utf-8",
    );
    const stepOut = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
      "--step",
      "2.1",
      "--workflow",
      "fenced",
      "--platform",
      "Codex",
    ]);
    expect(stepOut.status, stepOut.stderr).toBe(0);
    expect(stepOut.stdout).toContain("LITERAL_FENCE_EXAMPLE");
    expect(stepOut.stdout).toContain("[Claude Code]");
    expect(stepOut.stdout).toContain("CODEX_REAL_STEP");
  });

  it("enforces P1-9 strict start gate, P2-11 inner-CLI platform precedence, MR-4 session isolation, and P2-14 partial gitignore", () => {
    // P1-9a: task.py start must refuse explicit missing task.json.workflow (no fallback to global workflow.md)
    const createRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "Pinned Missing",
      "--description",
      "Check strict start gate",
      "--slug",
      "pinned-missing",
    ]);
    expect(createRes.status).toBe(0);
    const taskRel = createRes.stdout.trim();
    const taskJsonPath = path.join(tmpDir, taskRel, "task.json");
    const taskData = JSON.parse(fs.readFileSync(taskJsonPath, "utf-8")) as Record<string, unknown>;
    taskData.workflow = "does-not-exist";
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskData, null, 2));

    const startMissingWf = runPy(tmpDir, ".trellis/scripts/task.py", ["start", taskRel]);
    expect(startMissingWf.status).toBe(1);
    expect(startMissingWf.stderr).toContain("does-not-exist");

    // P1-9b: emptied global workflow.md must NEVER bypass contract validation
    delete taskData.workflow;
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskData, null, 2));
    fs.writeFileSync(path.join(tmpDir, ".trellis", "workflow.md"), "   \n", "utf-8");
    const startEmptyWf = runPy(tmpDir, ".trellis/scripts/task.py", ["start", taskRel]);
    expect(startEmptyWf.status).toBe(1);

    // P1-9c: 1-line truncated workflow.md with .trellis/.version present must NOT be exempted as test stub
    fs.writeFileSync(path.join(tmpDir, ".trellis", ".version"), "0.6.14\n", "utf-8");
    fs.writeFileSync(path.join(tmpDir, ".trellis", "workflow.md"), "# Truncated\n", "utf-8");
    const startTruncated = runPy(tmpDir, ".trellis/scripts/task.py", ["start", taskRel]);
    expect(startTruncated.status).toBe(1);

    // Restore valid workflow.md
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      makeValidWorkflow("RESTORED"),
      "utf-8",
    );

    // P2-11: Inner CLI env (CODEX_THREAD_ID) beats outer IDE env (ANTIGRAVITY_PROJECT_DIR)
    const innerCliRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation"],
      {
        env: {
          ANTIGRAVITY_PROJECT_DIR: tmpDir,
          CODEX_THREAD_ID: "thread-inner-1",
        },
      },
    );
    expect(innerCliRes.status).toBe(0);
    expect(innerCliRes.stdout).toContain("CODEX_CONT_RESTORED");
    expect(innerCliRes.stdout).not.toContain("AGY_CONT_RESTORED");

    // MR-4: session-scoped archived branch hints must NOT bleed across different sessions or contextless runs
    execFileSync("git", ["init"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Repo\n");
    // P2-14: partial .gitignore (`.trellis/*`) must still be detected cleanly
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), ".trellis/*\n");
    execFileSync("git", ["add", "README.md", ".gitignore"], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir });
    execFileSync("git", ["branch", "feat/session-a"], { cwd: tmpDir });

    taskData.branch = "feat/session-a";
    taskData.worktree_path = tmpDir;
    fs.writeFileSync(taskJsonPath, JSON.stringify(taskData, null, 2));

    const archA = runPy(tmpDir, ".trellis/scripts/task.py", ["archive", "pinned-missing"], {
      env: { TRELLIS_CONTEXT_ID: "session_A" },
    });
    expect(archA.status, archA.stderr + archA.stdout).toBe(0);

    // Session B must NOT receive session A's archived branch hint
    const sessB = runPy(
      tmpDir,
      ".trellis/scripts/add_session.py",
      ["--title", "Session B", "--summary", "Different session"],
      { env: { TRELLIS_CONTEXT_ID: "session_B" } },
    );
    expect(sessB.status, sessB.stderr + sessB.stdout).toBe(0);
    const journalB = fs.readFileSync(
      path.join(tmpDir, ".trellis", "workspace", "tester", "journal-1.md"),
      "utf-8",
    );
    expect(journalB).not.toContain("feat/session-a");

    // Batch B wiring: `task.py spec-check --help` advertises `--drift`
    const helpRes = runPy(tmpDir, ".trellis/scripts/task.py", ["spec-check", "--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("--drift");
  });
});
