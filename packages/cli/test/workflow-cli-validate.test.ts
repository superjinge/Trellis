import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  detectInstalledPlatforms,
  generateMinimalWorkflowTemplate,
  parseWorkflowCapabilities,
  stripFrontmatter,
  stripInlineYamlComment,
  validateWorkflowContent,
  validateWorkflowFile,
} from "../src/utils/workflow-validator.js";
import {
  runCreateWorkflowCommand,
  runValidateWorkflowCommand,
  runWorkflowCommand,
  WorkflowCommandError,
} from "../src/commands/workflow.js";
import { workflowMdTemplate } from "../src/templates/trellis/index.js";
import {
  getBundledSkillTemplates,
  getCommandTemplates,
  getSkillTemplates,
} from "../src/templates/common/index.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

function buildValidStandardWorkflow(overrides?: {
  inProgressBody?: string;
  extraFrontmatter?: string;
  step21Body?: string;
  continuationBody?: string;
}): string {
  const fm = overrides?.extraFrontmatter ?? "";
  const inProgress =
    overrides?.inProgressBody ?? "Follow 2.1 -> finish in main session.";
  const step21 =
    overrides?.step21Body ??
    [
      "[Claude Code, Cursor, Antigravity, ZCode]",
      "Dispatch trellis-implement sub-agent.",
      "[/Claude Code, Cursor, Antigravity, ZCode]",
      "",
      "[codex-inline, Kilo, Devin]",
      "Implement directly in main session.",
      "[/codex-inline, Kilo, Devin]",
    ].join("\n");
  const cont =
    overrides?.continuationBody ??
    [
      "Resume only CURRENT TASK.",
      "- status=planning -> 1.0",
      "- status=in_progress -> 2.1",
    ].join("\n");

  return `${fm}# Custom Workflow

## Phase Index

### Phase 1: Plan
- 1.0 Create task \`[required · once]\`

[workflow-state:no_task]
Ask for consent before creating a task.
[/workflow-state:no_task]

[workflow-state:task_error]
Repair task.json before continuing.
[/workflow-state:task_error]

[workflow-state:planning]
Stay in planning until reviewed.
[/workflow-state:planning]

[workflow-state:planning-inline]
Stay in planning (inline).
[/workflow-state:planning-inline]

### Phase 2: Execute
- 2.1 Implement \`[required · repeatable]\`
- 2.2a Review \`[required · repeatable]\`

[workflow-state:in_progress]
${inProgress}
[/workflow-state:in_progress]

[workflow-state:in_progress-inline]
Implement inline and verify.
[/workflow-state:in_progress-inline]

[trellis-continuation]
${cont}
[/trellis-continuation]

## Phase 1: Plan

#### 1.0 Create task
Run task.py create with --description.

## Phase 2: Execute

#### 2.1 Implement
${step21}

#### 2.2a Review
Review all changed worktrees.
`;
}

describe("workflow-validator: frontmatter & capabilities", () => {
  it("defaults all capabilities to true when frontmatter is absent", () => {
    const caps = parseWorkflowCapabilities("# Plain workflow\n");
    expect(caps).toEqual({
      require_context_manifests: true,
      require_branch_on_archive: true,
      subagents: true,
    });
  });

  it("parses boolean capability overrides and strips frontmatter cleanly", () => {
    const raw = [
      "---",
      "require_context_manifests: false # verify-only",
      "require_branch_on_archive: no",
      "subagents: false",
      "---",
      "# Verify Workflow",
      "",
      "Body line.",
    ].join("\n");

    expect(parseWorkflowCapabilities(raw)).toEqual({
      require_context_manifests: false,
      require_branch_on_archive: false,
      subagents: false,
    });
    expect(stripFrontmatter(raw)).toBe("# Verify Workflow\n\nBody line.");
  });
});

describe("workflow-validator: W01-W06 and W08 rules", () => {
  it("passes bundled native workflowMdTemplate with zero errors and warnings", () => {
    const res = validateWorkflowContent(workflowMdTemplate, {
      filename: ".trellis/workflow.md",
      installedPlatforms: ["claude", "cursor", "antigravity", "zcode", "codex"],
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("passes generated minimal workflow template strictly", () => {
    const minimal = generateMinimalWorkflowTemplate("verify-only");
    const res = validateWorkflowContent(minimal, {
      filename: ".trellis/workflows/verify-only.md",
      installedPlatforms: ["claude", "antigravity"],
    });
    expect(res.capabilities).toEqual({
      require_context_manifests: false,
      require_branch_on_archive: false,
      subagents: false,
    });
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("W01: rejects invalid library filenames like review-first.custom.md and nested subdirs", () => {
    const dotted = validateWorkflowContent(buildValidStandardWorkflow(), {
      filename: ".trellis/workflows/review-first.custom.md",
    });
    expect(dotted.ok).toBe(false);
    expect(dotted.errors.some((e) => e.code === "W01")).toBe(true);

    const nested = validateWorkflowContent(buildValidStandardWorkflow(), {
      filename: ".trellis/workflows/sub/foo.md",
    });
    expect(nested.ok).toBe(false);
    expect(nested.errors.some((e) => e.code === "W01")).toBe(true);

    const nestedAbs = validateWorkflowContent(buildValidStandardWorkflow(), {
      filename: "/tmp/repo/.trellis/workflows/sub/foo.md",
    });
    expect(nestedAbs.ok).toBe(false);
    expect(nestedAbs.errors.some((e) => e.code === "W01")).toBe(true);
  });

  it("W02: rejects missing Phase Index or missing subsequent H2 boundary", () => {
    const noIndex = "# Workflow\n\n## Phase 1: Plan\n\n#### 1.0 Create\nBody.\n";
    expect(
      validateWorkflowContent(noIndex).errors.some((e) => e.code === "W02"),
    ).toBe(true);

    const noBoundary = [
      "## Phase Index",
      "### Phase 1: Plan",
      "- 1.0 Create",
      "[workflow-state:no_task]\na\n[/workflow-state:no_task]",
      "[workflow-state:task_error]\na\n[/workflow-state:task_error]",
      "[workflow-state:planning]\na\n[/workflow-state:planning]",
      "[workflow-state:in_progress]\na\n[/workflow-state:in_progress]",
      "[trellis-continuation]\na\n[/trellis-continuation]",
    ].join("\n");
    const res = validateWorkflowContent(noBoundary);
    expect(res.errors.some((e) => e.code === "W02")).toBe(true);
  });

  it("W03: catches missing required states, mismatched close tags, and empty blocks", () => {
    const broken = buildValidStandardWorkflow().replace(
      "[/workflow-state:planning]",
      "[/workflow-state:in_progress]",
    );
    const res = validateWorkflowContent(broken);
    expect(res.ok).toBe(false);
    expect(res.errors.some((e) => e.code === "W03")).toBe(true);

    const missingInline = buildValidStandardWorkflow()
      .replace(
        /\[workflow-state:planning-inline\][\s\S]*?\[\/workflow-state:planning-inline\]\n/,
        "",
      )
      .replace(
        /\[workflow-state:in_progress-inline\][\s\S]*?\[\/workflow-state:in_progress-inline\]\n/,
        "",
      );
    // Fails when subagents defaults to true
    expect(
      validateWorkflowContent(missingInline).errors.some(
        (e) => e.code === "W03" && e.message.includes("planning-inline"),
      ),
    ).toBe(true);

    // Passes when frontmatter sets subagents: false
    const withSubagentsFalse = `---\nsubagents: false\n---\n${missingInline}`;
    expect(validateWorkflowContent(withSubagentsFalse).ok).toBe(true);
  });

  it("W04: enforces single non-empty closed [trellis-continuation] block", () => {
    const missing = buildValidStandardWorkflow().replace(
      /\[trellis-continuation\][\s\S]*?\[\/trellis-continuation\]/,
      "",
    );
    expect(
      validateWorkflowContent(missing).errors.some((e) => e.code === "W04"),
    ).toBe(true);

    const empty = buildValidStandardWorkflow({ continuationBody: "   " });
    expect(
      validateWorkflowContent(empty).errors.some((e) => e.code === "W04"),
    ).toBe(true);

    const dup = `${buildValidStandardWorkflow()}\n[trellis-continuation]\nsecond\n[/trellis-continuation]\n`;
    expect(
      validateWorkflowContent(dup).errors.some((e) => e.code === "W04"),
    ).toBe(true);
  });

  it("W05: checks bidirectional step reachability and rejects invalid step ids", () => {
    const missingBodyStep = buildValidStandardWorkflow().replace(
      /#### 2\.2a Review[\s\S]*$/,
      "",
    );
    expect(
      validateWorkflowContent(missingBodyStep).errors.some(
        (e) => e.code === "W05" && e.message.includes("2.2a"),
      ),
    ).toBe(true);

    const orphanBodyStep = `${buildValidStandardWorkflow()}\n#### 2.9 Orphan\nOrphan instructions.\n`;
    expect(
      validateWorkflowContent(orphanBodyStep).errors.some(
        (e) => e.code === "W05" && e.message.includes("2.9"),
      ),
    ).toBe(true);

    const badStepId = `${buildValidStandardWorkflow()}\n#### 1A.1 Invalid\nBad id.\n`;
    expect(
      validateWorkflowContent(badStepId).errors.some(
        (e) => e.code === "W05" && e.message.includes("1A.1"),
      ),
    ).toBe(true);
  });

  it("W06: detects unbalanced platform markers and empty filtering for installed platforms", () => {
    const mismatched = buildValidStandardWorkflow({
      step21Body: [
        "[Claude Code, Cursor]",
        "Dispatch implement.",
        "[/Claude Code]",
      ].join("\n"),
    });
    expect(
      validateWorkflowContent(mismatched).errors.some((e) => e.code === "W06"),
    ).toBe(true);

    // Step 2.1 omits Snow, while Snow is installed -> W06 error
    const missingSnow = buildValidStandardWorkflow();
    const res = validateWorkflowContent(missingSnow, {
      installedPlatforms: ["claude", "snow"],
    });
    expect(res.ok).toBe(false);
    expect(
      res.errors.some(
        (e) => e.code === "W06" && e.message.includes('"snow"'),
      ),
    ).toBe(true);

    // Platform markers inside fenced code blocks must not trigger W06
    const fencedOnly = buildValidStandardWorkflow({
      step21Body: [
        "Example of platform marker syntax:",
        "",
        "```markdown",
        "[Claude Code]",
        "Example only inside code fence.",
        "[/Claude Code]",
        "```",
      ].join("\n"),
    });
    const fencedRes = validateWorkflowContent(fencedOnly, {
      installedPlatforms: ["claude", "snow"],
    });
    expect(fencedRes.ok).toBe(true);
    expect(fencedRes.errors).toEqual([]);

    // Fenced example inside a real platform block must not corrupt filtering
    const nestedFence = buildValidStandardWorkflow({
      step21Body: [
        "[Claude Code, Snow]",
        "Run step.",
        "```markdown",
        "[Cursor]",
        "Example inside fence.",
        "[/Cursor]",
        "```",
        "[/Claude Code, Snow]",
      ].join("\n"),
    });
    const nestedFenceRes = validateWorkflowContent(nestedFence, {
      installedPlatforms: ["claude", "snow"],
    });
    expect(nestedFenceRes.ok).toBe(true);
    expect(nestedFenceRes.errors).toEqual([]);
  });

  it("W03: catches malformed bare [workflow-state] without false W06 and trailing text", () => {
    const bareMalformed = `${buildValidStandardWorkflow()}\n[workflow-state]\n`;
    const bareRes = validateWorkflowContent(bareMalformed);
    expect(bareRes.ok).toBe(false);
    expect(bareRes.errors.map((e) => e.code)).toEqual(["W03"]);

    const trailingMalformed = `${buildValidStandardWorkflow()}\n[workflow-state:extra] trailing\n`;
    const trailingRes = validateWorkflowContent(trailingMalformed);
    expect(trailingRes.ok).toBe(false);
    expect(trailingRes.errors.map((e) => e.code)).toEqual(["W03"]);
  });

  it("detectInstalledPlatforms aligns Antigravity detection with Python", () => {
    const cases: {
      setup: (root: string) => void;
      expected: string[];
    }[] = [
      {
        setup: (r) => fs.mkdirSync(path.join(r, ".agent"), { recursive: true }),
        expected: ["antigravity"],
      },
      {
        setup: (r) => {
          fs.mkdirSync(path.join(r, ".agents"), { recursive: true });
          fs.writeFileSync(path.join(r, ".agents", "hooks.json"), "{}", "utf-8");
        },
        expected: ["antigravity"],
      },
      {
        setup: (r) =>
          fs.mkdirSync(path.join(r, ".agents", "hooks"), { recursive: true }),
        expected: ["antigravity"],
      },
      {
        setup: (r) =>
          fs.mkdirSync(path.join(r, ".agents", "agents"), { recursive: true }),
        expected: ["antigravity"],
      },
      {
        setup: (r) => fs.mkdirSync(path.join(r, ".agents"), { recursive: true }),
        expected: ["antigravity"],
      },
      {
        setup: (r) => {
          fs.mkdirSync(path.join(r, ".agents", "skills"), { recursive: true });
          fs.mkdirSync(path.join(r, ".codex"), { recursive: true });
        },
        expected: ["codex"],
      },
    ];

    for (const tc of cases) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-plat-"));
      try {
        tc.setup(dir);
        expect(detectInstalledPlatforms(dir)).toEqual(tc.expected);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("stripInlineYamlComment preserves unspaced # inside values and strips whitespace-prefixed comments", () => {
    expect(stripInlineYamlComment("tdd # team default")).toBe("tdd");
    expect(stripInlineYamlComment('"tdd" # team default')).toBe('"tdd"');
    expect(stripInlineYamlComment("bad#id")).toBe("bad#id");
    expect(stripInlineYamlComment("bad#id # trailing")).toBe("bad#id");
  });

  it("W08: warns > 1000 chars and errors > 2000 chars on [workflow-state:*] bodies", () => {
    const soft = validateWorkflowContent(
      buildValidStandardWorkflow({ inProgressBody: "x".repeat(1005) }),
    );
    expect(soft.ok).toBe(true);
    expect(soft.warnings.some((w) => w.code === "W08")).toBe(true);

    const hard = validateWorkflowContent(
      buildValidStandardWorkflow({ inProgressBody: "x".repeat(2005) }),
    );
    expect(hard.ok).toBe(false);
    expect(hard.errors.some((e) => e.code === "W08")).toBe(true);
  });
});

describe("trellis workflow CLI guardrails (validate / create / save / list)", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-cli-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis", "workflows"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      workflowMdTemplate,
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "# default_workflow: native\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\n",
      "utf-8",
    );
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("create --profile minimal creates a strict-valid workflow without mutating defaults", async () => {
    await runCreateWorkflowCommand("verify-only", {
      profile: "minimal",
      skipDefaults: true,
    });

    const createdPath = path.join(
      tmpDir,
      ".trellis",
      "workflows",
      "verify-only.md",
    );
    expect(fs.existsSync(createdPath)).toBe(true);

    const report = runValidateWorkflowCommand("verify-only", { strict: true });
    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0].errors).toEqual([]);
    expect(report.results[0].warnings).toEqual([]);

    // Default isolation: config.yaml and .developer untouched
    expect(
      fs.readFileSync(path.join(tmpDir, ".trellis", "config.yaml"), "utf-8"),
    ).not.toContain("default_workflow: verify-only");
    expect(
      fs.readFileSync(path.join(tmpDir, ".trellis", ".developer"), "utf-8"),
    ).not.toContain("workflow=verify-only");
  });

  it("create --from copies a local library workflow variant", async () => {
    const basePath = path.join(tmpDir, ".trellis", "workflows", "base-wf.md");
    fs.writeFileSync(basePath, buildValidStandardWorkflow(), "utf-8");

    await runCreateWorkflowCommand("derived-wf", {
      from: "base-wf",
      skipDefaults: true,
    });

    const derivedPath = path.join(
      tmpDir,
      ".trellis",
      "workflows",
      "derived-wf.md",
    );
    expect(fs.existsSync(derivedPath)).toBe(true);
    expect(
      validateWorkflowFile(derivedPath, { repoRoot: tmpDir }).ok,
    ).toBe(true);
  });

  it("rejects combining --from and --profile minimal", async () => {
    await expect(
      runCreateWorkflowCommand("bad-combo", {
        from: "native",
        profile: "minimal",
        skipDefaults: true,
      }),
    ).rejects.toThrow(WorkflowCommandError);
  });

  it("--list ignores invalid filenames like review-first.custom.md and warns on stderr", async () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.md"),
      buildValidStandardWorkflow(),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.custom.md"),
      "# notes",
      "utf-8",
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: 1, templates: [] }), { status: 200 })),
    );

    const logLines: string[] = [];
    const stderrLines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logLines.push(args.map(String).join(" "));
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    });

    await runWorkflowCommand({ list: true });

    const stdout = logLines.join("\n");
    const stderr = stderrLines.join("\n");
    expect(stdout).toContain("review-first");
    expect(stdout).not.toContain("review-first.custom");
    expect(stderr).toContain("review-first.custom.md");
  });

  it("--save blocks broken marketplace templates even with --force", async () => {
    const brokenTemplate = "# Broken Workflow\n\nNo markers here.\n";
    const index = {
      version: 1,
      templates: [
        {
          id: "broken",
          type: "workflow",
          name: "Broken",
          path: "workflows/broken/workflow.md",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/index.json")) {
          return new Response(JSON.stringify(index), { status: 200 });
        }
        return new Response(brokenTemplate, { status: 200 });
      }),
    );

    await expect(
      runWorkflowCommand({ save: "broken", force: true }),
    ).rejects.toThrow(/validation failed/i);

    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", "workflows", "broken.md")),
    ).toBe(false);
  });

  it("--save warns on missing referenced agents when saving a valid template", async () => {
    const withAgentRef = buildValidStandardWorkflow({
      step21Body: "Run `trellis channel spawn --agent custom-worker`.",
    });
    const index = {
      version: 1,
      templates: [
        {
          id: "channel-wf",
          type: "workflow",
          name: "Channel WF",
          path: "workflows/channel-wf/workflow.md",
        },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/index.json")) {
          return new Response(JSON.stringify(index), { status: 200 });
        }
        return new Response(withAgentRef, { status: 200 });
      }),
    );

    const stderrLines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderrLines.push(String(chunk));
      return true;
    });

    await runWorkflowCommand({ save: "channel-wf" });
    expect(stderrLines.join("\n")).toContain("custom-worker");
  });

  it("validate --all catches dirty filenames and --strict fails on W08 warnings", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.custom.md"),
      buildValidStandardWorkflow(),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "bloated.md"),
      buildValidStandardWorkflow({ inProgressBody: "a".repeat(1200) }),
      "utf-8",
    );

    const allReport = runValidateWorkflowCommand(undefined, {
      all: true,
      json: true,
    });
    expect(allReport.ok).toBe(false);
    const dirtyEntry = allReport.results.find((r) =>
      r.path.endsWith("review-first.custom.md"),
    );
    expect(dirtyEntry?.errors.some((e) => e.code === "W01")).toBe(true);

    const nonStrict = runValidateWorkflowCommand("bloated", { strict: false });
    expect(nonStrict.ok).toBe(true);
    expect(nonStrict.results[0].warnings.some((w) => w.code === "W08")).toBe(
      true,
    );

    const strict = runValidateWorkflowCommand("bloated", { strict: true });
    expect(strict.ok).toBe(false);
  });

  it("validate blocks path traversal ids like ../../outside and rejects <id> + --all", () => {
    // Even if an external markdown file exists at ../../outside.md (here <tmpDir>/outside.md),
    // positional <id> must reject path separators and "..".
    fs.writeFileSync(
      path.join(tmpDir, "outside.md"),
      buildValidStandardWorkflow(),
      "utf-8",
    );

    expect(() => runValidateWorkflowCommand("../../outside")).toThrow(
      WorkflowCommandError,
    );
    expect(() => runValidateWorkflowCommand("..\\outside")).toThrow(
      WorkflowCommandError,
    );
    expect(() => runValidateWorkflowCommand("sub/foo")).toThrow(
      WorkflowCommandError,
    );

    // Mutually exclusive: <id> + --all must fail
    expect(() =>
      runValidateWorkflowCommand("native", { all: true }),
    ).toThrow(WorkflowCommandError);
  });

  it("validate resolves native to .trellis/workflow.md and falls back .developer -> config.yaml -> workflow.md", () => {
    // native ALWAYS points to .trellis/workflow.md even if .trellis/workflows/native.md exists
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "native.md"),
      "# Broken library native\n",
      "utf-8",
    );
    const nativeReport = runValidateWorkflowCommand("native");
    expect(nativeReport.ok).toBe(true);
    expect(nativeReport.results).toHaveLength(1);
    expect(nativeReport.results[0].path).toBe(".trellis/workflow.md");

    // When .developer points to a missing id, default validation must fall back to config.yaml default_workflow
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "team-wf.md"),
      buildValidStandardWorkflow(),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\nworkflow=nonexistent-personal\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      'default_workflow: first-ignored\ndefault_workflow: "team-wf" # active team default\n',
      "utf-8",
    );

    const fallbackReport = runValidateWorkflowCommand(undefined);
    expect(fallbackReport.ok).toBe(true);
    expect(fallbackReport.results).toHaveLength(1);
    expect(fallbackReport.results[0].path).toBe(
      ".trellis/workflows/team-wf.md",
    );

    // config.yaml value `bad#id` must NOT be truncated to `bad` even if bad.md exists
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "bad.md"),
      "# Broken\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: bad#id\n",
      "utf-8",
    );

    const badHashReport = runValidateWorkflowCommand(undefined);
    expect(badHashReport.ok).toBe(true);
    expect(badHashReport.results).toHaveLength(1);
    expect(badHashReport.results[0].path).toBe(".trellis/workflow.md");
  });

  it("validate flags nested .trellis/workflows/sub/foo.md with W01", () => {
    const subDir = path.join(tmpDir, ".trellis", "workflows", "sub");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, "foo.md"),
      buildValidStandardWorkflow(),
      "utf-8",
    );

    const report = runValidateWorkflowCommand(".trellis/workflows/sub/foo.md");
    expect(report.ok).toBe(false);
    expect(report.results[0].errors.some((e) => e.code === "W01")).toBe(true);
  });
});

describe("bundled templates & skills guardrail hygiene", () => {
  it("native workflow.md fixes task.py create, list-context, update note, and hook path", () => {
    expect(workflowMdTemplate).toContain(
      'task.py create "<title>" --description "<desc>"',
    );
    expect(workflowMdTemplate).toContain(
      'task.py create "<task title>" --description "<summary>" --slug <name>',
    );
    expect(workflowMdTemplate).not.toContain("list-context <name> [action]");
    expect(workflowMdTemplate).not.toContain("block-level managed replacement");
    expect(workflowMdTemplate).not.toContain(
      ".trellis/scripts/inject-workflow-state.py",
    );
  });

  it("trellis-meta enforces 5-step authoring gate and variant workflow library", () => {
    const meta = getBundledSkillTemplates().find(
      (s) => s.name === "trellis-meta",
    );
    const changeWf = meta?.files.find(
      (f) => f.relativePath === "references/customize-local/change-workflow.md",
    )?.content;
    const archWf = meta?.files.find(
      (f) => f.relativePath === "references/local-architecture/workflow.md",
    )?.content;
    expect(changeWf).toBeDefined();
    expect(changeWf).toContain("Mandatory 5-Step Authoring Gate");
    expect(changeWf).toContain("trellis workflow validate");
    expect(changeWf).toContain("--profile minimal");
    expect(changeWf).toContain("get_context.py --mode continuation --workflow");
    expect(archWf).toBeDefined();
    expect(archWf).not.toContain("The bottom of `workflow.md`");
    expect(archWf).toContain(".trellis/workflows/<id>.md");
  });

  it("common check, break-loop, and finish-work templates honor multi-worktree and workflow neutrality", () => {
    const skills = getSkillTemplates();
    const commands = getCommandTemplates();
    const check = skills.find((s) => s.name === "check")?.content ?? "";
    const breakLoop = skills.find((s) => s.name === "break-loop")?.content ?? "";
    const finishWork =
      commands.find((c) => c.name === "finish-work")?.content ?? "";

    expect(check).toContain("git -C");
    expect(check).toContain("Do **not** edit `.trellis/spec/` directly");
    expect(breakLoop).not.toContain("src/templates/markdown/spec/");
    expect(finishWork).not.toContain("Phase 3.4");
  });

  it("trellis-decompose bundled skill ships with DAG contract guardrails and {{PYTHON_CMD}}", () => {
    const decompose = getBundledSkillTemplates().find(
      (s) => s.name === "trellis-decompose",
    );
    expect(decompose).toBeDefined();

    const skillMd = decompose?.files.find(
      (f) => f.relativePath === "SKILL.md",
    )?.content;
    const patternsMd = decompose?.files.find(
      (f) => f.relativePath === "references/decomposition-patterns.md",
    )?.content;

    expect(skillMd).toBeDefined();
    expect(patternsMd).toBeDefined();
    expect(skillMd).toContain("name: trellis-decompose");
    expect(skillMd).toContain(
      '{{PYTHON_CMD}} ./.trellis/scripts/task.py create "<child title>" --description "<one-line summary>" --slug <slug> --parent <parent-dir> --no-start',
    );
    expect(skillMd).toContain("Blocked by");
    expect(skillMd).toContain("Interfaces — Produces");
    expect(skillMd).toContain("Interfaces — Consumes");
    expect(skillMd).toContain("references/decomposition-patterns.md");
    expect(patternsMd).toContain("Master Task DAG");
    expect(patternsMd).toContain("Blocked by");
  });

  it("brainstorm, check, and workflow templates include optional scenario skill soft-routing hooks", () => {
    const skills = getSkillTemplates();
    const brainstorm = skills.find((s) => s.name === "brainstorm")?.content ?? "";
    const check = skills.find((s) => s.name === "check")?.content ?? "";

    expect(brainstorm).toContain("## Optional Scenario Skill Routing");
    expect(brainstorm).toContain("trellis-decompose");
    expect(brainstorm).toContain("prototype");
    expect(brainstorm).toContain("wayfinder");
    expect(brainstorm).toContain("DESIGN-IT-TWICE");
    expect(brainstorm).toContain("domain-modeling");

    expect(check).toContain("## Optional Deep Stack Audit (Pre-Commit / Multi-File)");
    expect(check).toContain("code-review-expert");
    expect(check).toContain("references/custom/INDEX.md");
    expect(check).toContain("Spec-Update Candidates");
    expect(check).toContain("Custom-Reference Candidates");
    expect(check).toContain("interrogate");

    expect(workflowMdTemplate).toContain("trellis-decompose");
    expect(workflowMdTemplate).toContain("Scenario skill: <name>");
    expect(workflowMdTemplate).toContain("code-review-expert");
    expect(workflowMdTemplate).not.toContain("hm-dev-self-test");

    // Body parity between common/skills/{brainstorm,check}.md and copilot/prompts/{brainstorm,check}.prompt.md
    const templatesRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "templates",
    );
    for (const name of ["brainstorm", "check"] as const) {
      const commonBody = stripFrontmatter(
        fs.readFileSync(
          path.join(templatesRoot, "common", "skills", `${name}.md`),
          "utf-8",
        ),
      ).trim();
      const copilotBody = stripFrontmatter(
        fs.readFileSync(
          path.join(templatesRoot, "copilot", "prompts", `${name}.prompt.md`),
          "utf-8",
        ),
      ).trim();
      expect(copilotBody, `${name}.prompt.md body must match common/skills/${name}.md`).toBe(
        commonBody,
      );
    }
  });
});
