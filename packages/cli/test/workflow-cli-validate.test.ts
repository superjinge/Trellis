import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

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
import { collectCopilotTemplates } from "../src/configurators/copilot.js";
import { workflowMdTemplate } from "../src/templates/trellis/index.js";
import {
  getBundledSkillTemplates,
  getCommandTemplates,
  getSkillTemplates,
} from "../src/templates/common/index.js";
import { getExtensionTemplate as getOmpExtensionTemplate } from "../src/templates/omp/index.js";
import { getExtensionTemplate as getPiExtensionTemplate } from "../src/templates/pi/index.js";
import { TrellisContext } from "../src/templates/opencode/lib/trellis-context.js";
import injectOpenCodeSubagentPlugin from "../src/templates/opencode/plugins/inject-subagent-context.js";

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

  it("trellis-elevate bundled skill ships with 4 lenses, neutral {{PYTHON_CMD}}, High-Conviction gate, and trellis-decompose handoff", () => {
    const elevate = getBundledSkillTemplates().find(
      (s) => s.name === "trellis-elevate",
    );
    expect(elevate).toBeDefined();

    const skillMd = elevate?.files.find(
      (f) => f.relativePath === "SKILL.md",
    )?.content;
    const lensesMd = elevate?.files.find(
      (f) => f.relativePath === "references/elevation-lenses.md",
    )?.content;

    expect(skillMd).toBeDefined();
    expect(lensesMd).toBeDefined();
    expect(skillMd).toContain("name: trellis-elevate");
    expect(skillMd).toContain(
      '{{PYTHON_CMD}} ./.trellis/scripts/task.py create "<child title>" --description "<one-line summary>" --slug <slug> --parent <parent-dir> --no-start',
    );
    expect(skillMd).not.toContain("--platform");
    expect(skillMd).toContain("trellis-decompose");
    expect(skillMd).toContain(
      "do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?",
    );
    expect(skillMd).toContain("references/elevation-lenses.md");
    for (const lens of [
      "Implicit State Machine & UX/DX/AX Elevation",
      "100x Performance & Bottlenecks",
      "Via Negativa Simplification",
      "Implicit Invariants, Counterexamples & Property-Test Hardening",
    ]) {
      expect(lensesMd).toContain(lens);
    }
  });

  it("brainstorm, check, and workflow templates include optional scenario skill soft-routing hooks", () => {
    const skills = getSkillTemplates();
    const brainstorm = skills.find((s) => s.name === "brainstorm")?.content ?? "";
    const check = skills.find((s) => s.name === "check")?.content ?? "";

    expect(brainstorm).toContain("## Optional Scenario Skill Routing");
    expect(brainstorm).toContain("trellis-decompose");
    expect(brainstorm).toContain("trellis-elevate");
    expect(brainstorm).toContain("prototype");
    expect(brainstorm).toContain("wayfinder");
    expect(brainstorm).toContain("DESIGN-IT-TWICE");
    expect(brainstorm).toContain("domain-modeling");
    expect(brainstorm).toContain(
      "do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?",
    );
    expect(brainstorm).toContain("Implicit State Machine Check");
    expect(brainstorm).toContain("UX / DX / AX");
    expect(brainstorm.trimEnd().split("\n").length).toBeLessThanOrEqual(178);

    expect(check).toContain("## Optional Deep Stack Audit (Pre-Commit / Multi-File)");
    expect(check).toContain("code-review-expert");
    expect(check).toContain("references/custom/INDEX.md");
    expect(check).toContain("Spec-Update Candidates");
    expect(check).toContain("Custom-Reference Candidates");
    expect(check).toContain("interrogate");
    expect(check).toContain("Unspecified Taste Decisions");
    expect(check).toContain("implicit state machines");
    expect(check).toContain(
      "do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?",
    );

    expect(workflowMdTemplate).toContain("trellis-decompose");
    expect(workflowMdTemplate).toContain("Scenario skill: <name>");
    expect(workflowMdTemplate).toContain("code-review-expert");
    expect(workflowMdTemplate).not.toContain("hm-dev-self-test");

    // Body parity between common/skills/{brainstorm,before-dev,check}.md and copilot/prompts/{brainstorm,before-dev,check}.prompt.md
    const templatesRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "templates",
    );
    for (const name of ["brainstorm", "before-dev", "check"] as const) {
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

    const breakLoopPrompt = fs.readFileSync(
      path.join(templatesRoot, "copilot", "prompts", "break-loop.prompt.md"),
      "utf-8",
    );
    expect(breakLoopPrompt).toContain("implicit invariant");
    expect(breakLoopPrompt).toContain("property-based");
    expect(breakLoopPrompt).toContain("/update-spec");
  });
});

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";

const CHECK_TEMPLATE_REL_PATHS = [
  "antigravity/agents/trellis-check.md",
  "claude/agents/trellis-check.md",
  "codebuddy/agents/trellis-check.md",
  "cursor/agents/trellis-check.md",
  "droid/droids/trellis-check.md",
  "gemini/agents/trellis-check.md",
  "grok/agents/trellis-check.md",
  "kimi/agents/trellis-check.md",
  "omp/agents/trellis-check.md",
  "opencode/agents/trellis-check.md",
  "pi/agents/trellis-check.md",
  "qoder/agents/trellis-check.md",
  "reasonix/agents/trellis-check.md",
  "snow/agents/trellis-check.md",
  "trae/agents/trellis-check.md",
  "zcode/agents/trellis-check.md",
  "codex/agents/trellis-check.toml",
  "kiro/agents/trellis-check.json",
  "trellis/agents/check.md",
] as const;

const IMPLEMENT_TEMPLATE_REL_PATHS = [
  "antigravity/agents/trellis-implement.md",
  "claude/agents/trellis-implement.md",
  "codebuddy/agents/trellis-implement.md",
  "cursor/agents/trellis-implement.md",
  "droid/droids/trellis-implement.md",
  "gemini/agents/trellis-implement.md",
  "grok/agents/trellis-implement.md",
  "kimi/agents/trellis-implement.md",
  "omp/agents/trellis-implement.md",
  "opencode/agents/trellis-implement.md",
  "pi/agents/trellis-implement.md",
  "qoder/agents/trellis-implement.md",
  "reasonix/agents/trellis-implement.md",
  "snow/agents/trellis-implement.md",
  "trae/agents/trellis-implement.md",
  "zcode/agents/trellis-implement.md",
  "codex/agents/trellis-implement.toml",
  "kiro/agents/trellis-implement.json",
  "trellis/agents/implement.md",
] as const;

const HIGH_CONVICTION_VERBATIM =
  "do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?";

function assertValidTomlIfAvailable(fullPath: string): void {
  const candidates =
    process.platform === "win32"
      ? [PYTHON_CMD, "py"]
      : [
          PYTHON_CMD,
          "python3.13",
          "python3.12",
          "python3.11",
          "/opt/homebrew/bin/python3.13",
          "/opt/homebrew/bin/python3.12",
          "/opt/homebrew/bin/python3.11",
        ];
  const probe = [
    "import sys, tomllib",
    "with open(sys.argv[1], 'rb') as f:",
    "    data = tomllib.load(f)",
    "assert isinstance(data.get('developer_instructions'), str) and data['developer_instructions'].strip()",
  ].join("\n");

  for (const bin of candidates) {
    try {
      execFileSync(bin, ["-c", probe, fullPath], { stdio: "pipe" });
      return;
    } catch (error) {
      const stderr = String(
        (error as { stderr?: Buffer | string }).stderr ?? "",
      );
      if (stderr.includes("ModuleNotFoundError") || (error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
  }

  // Fallback structural check when no Python 3.11+ interpreter exists
  const content = fs.readFileSync(fullPath, "utf-8");
  expect(content).toContain('developer_instructions = """');
  expect(content.trimEnd().endsWith('"""')).toBe(true);
}

const REQUIRED_CHECK_AUDIT_MARKERS = [
  "Optional Deep Stack Audit",
  "code-review-expert",
  "Headless",
  "Deep Stack Audit",
  "Loaded references",
  "Files in diff",
  "Skipped (reason:",
  "Spec-Update Candidates",
  "Custom-Reference Candidates",
] as const;

function createTempSkillHome(withSkill: boolean): {
  homeDir: string;
  skillPath: string;
} {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-skill-home-"));
  const skillDir = path.join(
    homeDir,
    ".gemini",
    "config",
    "skills",
    "code-review-expert",
  );
  const skillPath = path.join(skillDir, "SKILL.md");
  if (withSkill) {
    fs.mkdirSync(path.join(skillDir, "references", "custom"), {
      recursive: true,
    });
    fs.writeFileSync(skillPath, "# code-review-expert\nHeadless Mode\n", "utf-8");
    fs.writeFileSync(
      path.join(skillDir, "references", "custom", "INDEX.md"),
      "# Custom Index\n",
      "utf-8",
    );
  }
  return { homeDir, skillPath };
}

function withEnvHome<T>(tempHome: string, fn: () => T): T {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAppData = process.env.APPDATA;
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  delete process.env.APPDATA;
  try {
    return fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevAppData !== undefined) process.env.APPDATA = prevAppData;
  }
}

async function withEnvHomeAsync<T>(
  tempHome: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevAppData = process.env.APPDATA;
  process.env.HOME = tempHome;
  process.env.USERPROFILE = tempHome;
  delete process.env.APPDATA;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevAppData !== undefined) process.env.APPDATA = prevAppData;
  }
}

function transpileExtension<T>(
  source: string,
  cwd: string,
  extraEnv: NodeJS.ProcessEnv = {},
): T {
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const require = createRequire(import.meta.url);
  const moduleObject: { exports: Record<string, unknown> } = { exports: {} };
  const sandboxProcess = Object.create(process) as NodeJS.Process;
  const sandboxEnv = { ...process.env, ...extraEnv };
  delete sandboxEnv.TRELLIS_SUBAGENT_CHILD;
  delete sandboxEnv.TRELLIS_CONTEXT_ID;
  Object.defineProperty(sandboxProcess, "cwd", { value: () => cwd });
  Object.defineProperty(sandboxProcess, "env", { value: sandboxEnv });
  const sandbox = vm.createContext({
    Buffer,
    Date,
    console,
    exports: moduleObject.exports,
    module: moduleObject,
    process: sandboxProcess,
    require,
  });
  vm.runInContext(compiled, sandbox);
  return moduleObject.exports as T;
}

function createCheckTestProject(
  baseDir: string,
  platformPrefix: string,
  sessionId: string,
  taskSlug: string,
  opts?: { prdContent?: string; withPiAgent?: boolean },
): { root: string; taskDir: string; taskRel: string } {
  const root = path.join(baseDir, "repo");
  const taskRel = `.trellis/tasks/${taskSlug}`;
  const taskDir = path.join(root, taskRel);
  const sessionsDir = path.join(root, ".trellis", ".runtime", "sessions");
  const specDir = path.join(root, ".trellis", "spec");
  fs.mkdirSync(taskDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.mkdirSync(specDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, ".trellis", "workflow.md"),
    workflowMdTemplate,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "config.yaml"),
    "# default config\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(specDir, "check-spec.md"),
    "# Check Spec\nVerify boundaries.\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(specDir, "impl-spec.md"),
    "# Impl Spec\nWrite clean code.\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(taskDir, "task.json"),
    JSON.stringify({ id: taskSlug, status: "in_progress", title: "Audit test" }),
    "utf-8",
  );
  fs.writeFileSync(
    path.join(taskDir, "prd.md"),
    opts?.prdContent ?? "# PRD\nVerify Deep Stack Audit.\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(taskDir, "check.jsonl"),
    `${JSON.stringify({ file: ".trellis/spec/check-spec.md", reason: "check spec" })}\n`,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(taskDir, "implement.jsonl"),
    `${JSON.stringify({ file: ".trellis/spec/impl-spec.md", reason: "impl spec" })}\n`,
    "utf-8",
  );
  const safeSid = sessionId.replace(/[^A-Za-z0-9._-]+/g, "_");
  fs.writeFileSync(
    path.join(sessionsDir, `${platformPrefix}_${safeSid}.json`),
    JSON.stringify({ current_task: taskRel }),
    "utf-8",
  );
  if (opts?.withPiAgent) {
    fs.mkdirSync(path.join(root, ".pi", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".pi", "agents", "trellis-check.md"),
      "---\nname: trellis-check\n---\n# Check Agent\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(root, ".pi", "agents", "trellis-implement.md"),
      "---\nname: trellis-implement\n---\n# Implement Agent\n",
      "utf-8",
    );
  }
  return { root, taskDir, taskRel };
}

describe("trellis-check Deep Stack Audit & runtime injection (§3.5)", () => {
  const cliRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const repoRoot = path.resolve(cliRoot, "..", "..");
  const templatesRoot = path.join(cliRoot, "src", "templates");

  it("all 19 trellis-implement templates include Anti-Tweak-Spiral, Unspecified Taste Decisions, and Unverified Surfaces", () => {
    expect(IMPLEMENT_TEMPLATE_REL_PATHS).toHaveLength(19);
    for (const relPath of IMPLEMENT_TEMPLATE_REL_PATHS) {
      const fullPath = path.join(templatesRoot, relPath);
      expect(fs.existsSync(fullPath), `Missing implement template: ${relPath}`).toBe(true);
      const raw = fs.readFileSync(fullPath, "utf-8");
      if (relPath.endsWith(".toml")) {
        assertValidTomlIfAvailable(fullPath);
        expect(raw).toContain('developer_instructions = """');
        expect(raw.trimEnd().endsWith('"""')).toBe(true);
      }
      const text = relPath.endsWith(".json")
        ? ((JSON.parse(raw) as { prompt?: string }).prompt ?? "")
        : raw;

      expect(text, `${relPath} missing Anti-Tweak-Spiral`).toContain("Anti-Tweak-Spiral");
      expect(text.toLowerCase(), `${relPath} missing Unspecified Taste Decisions`).toContain(
        "unspecified taste decisions",
      );
      expect(text.toLowerCase(), `${relPath} missing Unverified disclosure`).toContain("unverified");
    }
  });

  it("all 19 trellis-check templates & Copilot reuse include Optional Deep Stack Audit rules and anti-silent-skip fields", () => {
    expect(CHECK_TEMPLATE_REL_PATHS).toHaveLength(19);
    for (const relPath of CHECK_TEMPLATE_REL_PATHS) {
      const fullPath = path.join(templatesRoot, relPath);
      expect(fs.existsSync(fullPath), `Missing check template: ${relPath}`).toBe(true);
      const raw = fs.readFileSync(fullPath, "utf-8");
      if (relPath.endsWith(".toml")) {
        assertValidTomlIfAvailable(fullPath);
      }
      const text = relPath.endsWith(".json")
        ? ((JSON.parse(raw) as { prompt?: string }).prompt ?? "")
        : raw;

      for (const marker of REQUIRED_CHECK_AUDIT_MARKERS) {
        expect(
          text,
          `${relPath} is missing required Deep Stack Audit marker "${marker}"`,
        ).toContain(marker);
      }
      expect(text, `${relPath} missing High-Conviction verbatim question`).toContain(
        HIGH_CONVICTION_VERBATIM,
      );
      expect(text, `${relPath} missing implicit state machine check`).toContain(
        "implicit state machine",
      );
      expect(text, `${relPath} missing Unspecified Taste Decisions audit`).toContain(
        "Unspecified Taste Decisions",
      );
      expect(text, `${relPath} missing Unverified / Mocked Surfaces`).toContain(
        "Unverified / Mocked Surfaces",
      );

      // Zero new ### headings added inside check templates
      const h3Count = text.split("\n").filter((l) => l.startsWith("### ")).length;
      const expectedH3 = relPath.endsWith(".toml")
        ? 0
        : relPath === "trellis/agents/check.md"
          ? 8
          : 13;
      expect(h3Count, `${relPath} ### heading count changed`).toBe(expectedH3);

      // Confirm Unverified / Mocked Surfaces sits inside Verification section
      const verificationHeading = relPath.endsWith(".toml")
        ? "## Verification"
        : "### Verification Results";
      const verificationIdx = text.indexOf(verificationHeading);
      const unverifiedIdx = text.indexOf("- Unverified / Mocked Surfaces:");
      expect(verificationIdx, `${relPath} missing ${verificationHeading}`).toBeGreaterThan(-1);
      expect(unverifiedIdx, `${relPath} missing - Unverified / Mocked Surfaces:`).toBeGreaterThan(
        verificationIdx,
      );
    }

    const copilotFiles = collectCopilotTemplates();
    const copilotCheck = copilotFiles.get(".github/agents/trellis-check.agent.md");
    expect(copilotCheck).toBeDefined();
    expect(copilotCheck).toContain("## Required: Load Trellis Context First");
    for (const marker of REQUIRED_CHECK_AUDIT_MARKERS) {
      expect(
        copilotCheck,
        `Copilot check agent is missing "${marker}"`,
      ).toContain(marker);
    }
    expect(copilotCheck).toContain(HIGH_CONVICTION_VERBATIM);
    expect(copilotCheck).toContain("implicit state machine");
    expect(copilotCheck).toContain("Unverified / Mocked Surfaces");
  });

  it("Python inject-subagent-context.py injects discovered code-review-expert for check/finish/codex and skips implement", () => {
    const hookPath = path.join(
      templatesRoot,
      "shared-hooks",
      "inject-subagent-context.py",
    );
    const installed = createTempSkillHome(true);
    const absent = createTempSkillHome(false);
    const probeScript = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('hook', sys.argv[1])",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "print(json.dumps({",
      "  'check': mod.build_check_prompt('Run check', 'CTX'),",
      "  'finish': mod.build_finish_prompt('Run finish', 'CTX'),",
      "  'codex_check': mod.build_codex_subagent_context('trellis-check', '.trellis/tasks/01-t', 'CTX'),",
      "  'impl': mod.build_implement_prompt('Run impl', 'CTX'),",
      "  'codex_impl': mod.build_codex_subagent_context('trellis-implement', '.trellis/tasks/01-t', 'CTX'),",
      "}))",
    ].join("\n");

    try {
      const runProbe = (homeDir: string) =>
        JSON.parse(
          execFileSync(PYTHON_CMD, ["-c", probeScript, hookPath], {
            env: {
              ...process.env,
              HOME: homeDir,
              USERPROFILE: homeDir,
              APPDATA: "",
            },
            encoding: "utf-8",
          }),
        ) as Record<
          "check" | "finish" | "codex_check" | "impl" | "codex_impl",
          string
        >;

      const withSkill = runProbe(installed.homeDir);
      for (const key of ["check", "finish", "codex_check"] as const) {
        expect(withSkill[key]).toContain("## Deep Stack Audit (code-review-expert)");
        expect(withSkill[key]).toContain(installed.skillPath);
        expect(withSkill[key]).toContain("Headless / Trellis Mode");
        expect(withSkill[key]).toContain("Pass: final");
      }
      expect(withSkill.finish).toContain("Finish pass detected");
      expect(withSkill.impl).not.toContain("code-review-expert");
      expect(withSkill.codex_impl).not.toContain("code-review-expert");

      const withoutSkill = runProbe(absent.homeDir);
      for (const key of ["check", "finish", "codex_check"] as const) {
        expect(withoutSkill[key]).toContain("## Deep Stack Audit (code-review-expert)");
        expect(withoutSkill[key]).toContain("not installed");
        expect(withoutSkill[key]).toContain(
          "Skipped (reason: code-review-expert not installed)",
        );
      }
    } finally {
      fs.rmSync(installed.homeDir, { recursive: true, force: true });
      fs.rmSync(absent.homeDir, { recursive: true, force: true });
    }
  });

  it("OpenCode discoverSkillPath & inject-subagent-context.js inject code-review-expert for check and finish", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-oc-audit-"));
    const installed = createTempSkillHome(true);
    const absent = createTempSkillHome(false);

    try {
      const { root, taskRel } = createCheckTestProject(
        workDir,
        "opencode",
        "oc-audit",
        "01-oc-audit",
      );

      await withEnvHomeAsync(installed.homeDir, async () => {
        const ctx = new TrellisContext(root);
        expect(ctx.discoverSkillPath("code-review-expert")).toBe(
          installed.skillPath,
        );

        const hooks = (await injectOpenCodeSubagentPlugin({
          directory: root,
          platform: "darwin",
          env: { HOME: installed.homeDir },
        })) as {
          "tool.execute.before": (
            input: { tool: string; sessionID: string },
            output: { args: { subagent_type: string; prompt: string } },
          ) => Promise<void>;
        };

        const checkOut = {
          args: {
            subagent_type: "trellis-check",
            prompt: `Active task: ${taskRel}\nCheck diff`,
          },
        };
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: "oc-audit" },
          checkOut,
        );
        expect(checkOut.args.prompt).toContain(
          "## Deep Stack Audit (code-review-expert)",
        );
        expect(checkOut.args.prompt).toContain(installed.skillPath);
        expect(checkOut.args.prompt).toContain("Headless / Trellis Mode");

        const finishOut = {
          args: {
            subagent_type: "trellis-check",
            prompt: `Active task: ${taskRel}\n[finish] Final check`,
          },
        };
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: "oc-audit" },
          finishOut,
        );
        expect(finishOut.args.prompt).toContain(installed.skillPath);
        expect(finishOut.args.prompt).toContain("Finish pass detected");

        const implOut = {
          args: {
            subagent_type: "trellis-implement",
            prompt: `Active task: ${taskRel}\nImplement feature`,
          },
        };
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: "oc-audit" },
          implOut,
        );
        expect(implOut.args.prompt).not.toContain("code-review-expert");
      });

      await withEnvHomeAsync(absent.homeDir, async () => {
        const ctx = new TrellisContext(root);
        expect(ctx.discoverSkillPath("code-review-expert")).toBeNull();
        const hooks = (await injectOpenCodeSubagentPlugin({
          directory: root,
          platform: "darwin",
          env: { HOME: absent.homeDir },
        })) as {
          "tool.execute.before": (
            input: { tool: string; sessionID: string },
            output: { args: { subagent_type: string; prompt: string } },
          ) => Promise<void>;
        };
        const absentOut = {
          args: {
            subagent_type: "trellis-check",
            prompt: `Active task: ${taskRel}\nCheck diff`,
          },
        };
        await hooks["tool.execute.before"](
          { tool: "task", sessionID: "oc-audit" },
          absentOut,
        );
        expect(absentOut.args.prompt).toContain("not installed");
        expect(absentOut.args.prompt).toContain(
          "Skipped (reason: code-review-expert not installed)",
        );
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(installed.homeDir, { recursive: true, force: true });
      fs.rmSync(absent.homeDir, { recursive: true, force: true });
    }
  });

  it("Pi extension buildPrompt injects discovered code-review-expert path & trigger rules for trellis-check", () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-pi-audit-"));
    const installed = createTempSkillHome(true);
    const absent = createTempSkillHome(false);
    const source = `${getPiExtensionTemplate()}\nexport { buildPrompt };\n`;

    try {
      const { root, taskRel } = createCheckTestProject(
        workDir,
        "pi",
        "pi-audit",
        "01-pi-audit",
        { withPiAgent: true },
      );

      withEnvHome(installed.homeDir, () => {
        const { buildPrompt } = transpileExtension<{
          buildPrompt: (
            rootDir: string,
            input: { agent?: string; prompt?: string },
            key: string | null,
          ) => string;
        }>(source, root, { HOME: installed.homeDir });

        const checkPrompt = buildPrompt(
          root,
          {
            agent: "trellis-check",
            prompt: `Active task: ${taskRel}\nPass: final\nDeep audit: required`,
          },
          "pi_pi-audit",
        );
        expect(checkPrompt).toContain("## Deep Stack Audit (code-review-expert)");
        expect(checkPrompt).toContain(installed.skillPath);
        expect(checkPrompt).toContain("Headless / Trellis Mode");
        expect(checkPrompt).toContain("Deep audit: required");

        const implPrompt = buildPrompt(
          root,
          {
            agent: "trellis-implement",
            prompt: `Active task: ${taskRel}\nImplement feature`,
          },
          "pi_pi-audit",
        );
        expect(implPrompt).not.toContain("code-review-expert");
      });

      withEnvHome(absent.homeDir, () => {
        const { buildPrompt } = transpileExtension<{
          buildPrompt: (
            rootDir: string,
            input: { agent?: string; prompt?: string },
            key: string | null,
          ) => string;
        }>(source, root, { HOME: absent.homeDir });

        const absentPrompt = buildPrompt(
          root,
          {
            agent: "trellis-check",
            prompt: `Active task: ${taskRel}\nCheck diff`,
          },
          "pi_pi-audit",
        );
        expect(absentPrompt).toContain("not installed");
        expect(absentPrompt).toContain(
          "Skipped (reason: code-review-expert not installed)",
        );
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(installed.homeDir, { recursive: true, force: true });
      fs.rmSync(absent.homeDir, { recursive: true, force: true });
    }
  });

  it("OMP extension session_start with PI_BLOCKED_AGENT=trellis-check injects Deep Stack Audit and SKILL.md path even with large prd.md", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-omp-audit-"));
    const installed = createTempSkillHome(true);
    const absent = createTempSkillHome(false);

    try {
      const { root } = createCheckTestProject(
        workDir,
        "omp",
        "omp_audit",
        "01-omp-audit",
        { prdContent: `# Large PRD\n${"x".repeat(60000)}\n` },
      );

      const runSessionStart = async (
        homeDir: string,
        blockedAgent: string,
      ): Promise<string> =>
        withEnvHomeAsync(homeDir, async () => {
          const mod = transpileExtension<{
            default?: (pi: {
              on: (
                event: string,
                handler: (event: unknown, ctx?: unknown) => unknown,
              ) => void;
              sendMessage: (msg: {
                customType?: string;
                content?: string;
              }) => Promise<void>;
            }) => void;
          }>(getOmpExtensionTemplate(), root, {
            HOME: homeDir,
            PI_BLOCKED_AGENT: blockedAgent,
          });
          const handlers = new Map<
            string,
            (event: unknown, ctx?: unknown) => unknown
          >();
          const messages: { customType?: string; content?: string }[] = [];
          mod.default?.({
            on: (event, handler) => handlers.set(event, handler),
            sendMessage: async (msg) => {
              messages.push(msg);
            },
          });
          const sessionStart = handlers.get("session_start");
          if (!sessionStart) {
            throw new Error("OMP extension did not register session_start");
          }
          await sessionStart(
            {},
            {
              cwd: root,
              sessionManager: { getSessionId: () => "omp/audit" },
              ui: { notify: () => undefined },
            },
          );
          return (
            messages.find((m) => m.customType === "trellis-task-context")
              ?.content ?? ""
          );
        });

      const checkContext = await runSessionStart(
        installed.homeDir,
        "trellis-check",
      );
      expect(checkContext).toContain("<task-context>");
      expect(checkContext).toContain("Deep Stack Audit");
      expect(checkContext).toContain(installed.skillPath);

      const absentContext = await runSessionStart(
        absent.homeDir,
        "trellis-check",
      );
      expect(absentContext).toContain("Deep Stack Audit");
      expect(absentContext).toContain("not installed");

      const implContext = await runSessionStart(
        installed.homeDir,
        "trellis-implement",
      );
      expect(implContext).toContain("<task-context>");
      expect(implContext).not.toContain("code-review-expert");
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(installed.homeDir, { recursive: true, force: true });
      fs.rmSync(absent.homeDir, { recursive: true, force: true });
    }
  });

  it("Antigravity build_antigravity_swarm_brief injects code-review-expert within 1300B (single) and 490B (sharded & long-path fallback)", () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-ag-audit-"));
    const installed = createTempSkillHome(true);
    const absent = createTempSkillHome(false);
    const scriptsDir = path.join(templatesRoot, "trellis", "scripts");

    const probePy = [
      "import json, sys",
      "from pathlib import Path",
      "sys.path.insert(0, sys.argv[1])",
      "from common.antigravity import build_antigravity_swarm_brief",
      "payload = json.loads(sys.argv[2])",
      "out = build_antigravity_swarm_brief(",
      "  payload['tc_args'],",
      "  trellis_root=Path(payload['root']),",
      "  code_root=Path(payload['root']),",
      "  task_dir=payload['task_rel'],",
      "  task_status='in_progress',",
      ")",
      "print(json.dumps({'brief': out}))",
    ].join("\n");

    const runProbe = (
      homeDir: string,
      root: string,
      taskRel: string,
      tcArgs: Record<string, unknown>,
    ): string => {
      const res = JSON.parse(
        execFileSync(
          PYTHON_CMD,
          ["-c", probePy, scriptsDir, JSON.stringify({ root, task_rel: taskRel, tc_args: tcArgs })],
          {
            env: {
              ...process.env,
              HOME: homeDir,
              USERPROFILE: homeDir,
              APPDATA: "",
            },
            encoding: "utf-8",
          },
        ),
      ) as { brief: string | null };
      return res.brief ?? "";
    };

    try {
      const shortProj = createCheckTestProject(
        workDir,
        "antigravity",
        "ag-short",
        "01-ag",
      );
      const baseBrief = "Verify diff.";

      // 1. Single verifier (installed & absent) <= 1300 bytes
      const singleBrief = runProbe(installed.homeDir, shortProj.root, shortProj.taskRel, {
        action: "add",
        name: "verifier",
        brief: baseBrief,
      });
      const singleOverhead =
        Buffer.byteLength(singleBrief, "utf-8") -
        Buffer.byteLength(baseBrief, "utf-8");
      expect(singleOverhead).toBeGreaterThan(0);
      expect(singleOverhead).toBeLessThanOrEqual(1300);
      expect(singleBrief).toContain("code-review-expert/SKILL.md");

      const singleAbsentBrief = runProbe(absent.homeDir, shortProj.root, shortProj.taskRel, {
        action: "add",
        name: "verifier",
        brief: baseBrief,
      });
      expect(
        Buffer.byteLength(singleAbsentBrief, "utf-8") -
          Buffer.byteLength(baseBrief, "utf-8"),
      ).toBeLessThanOrEqual(1300);
      expect(singleAbsentBrief).toContain("Deep stack audit: not installed");

      // 2. Sharded verifier (short-root fixture) <= 490 bytes, includes short-root or ~/ path
      const shortRootDir = fs.mkdtempSync("/tmp/ag-");
      try {
        const shortTaskRel = ".trellis/tasks/01-s";
        const shortTaskDir = path.join(shortRootDir, shortTaskRel);
        fs.mkdirSync(shortTaskDir, { recursive: true });
        fs.writeFileSync(
          path.join(shortTaskDir, "task.json"),
          JSON.stringify({ status: "in_progress" }),
          "utf-8",
        );
        fs.writeFileSync(
          path.join(shortTaskDir, "check.jsonl"),
          `${JSON.stringify({ file: ".trellis/spec/check.md" })}\n`,
          "utf-8",
        );
        const shardBrief = runProbe(installed.homeDir, shortRootDir, shortTaskRel, {
          action: "add",
          name: "verifier",
          tasks: ["a.ts", "b.ts"],
          brief: baseBrief,
        });
        const shardOverhead =
          Buffer.byteLength(shardBrief, "utf-8") -
          Buffer.byteLength(baseBrief, "utf-8");
        expect(shardOverhead).toBeGreaterThan(0);
        expect(shardOverhead).toBeLessThanOrEqual(490);
        expect(shardBrief).toContain("code-review-expert/SKILL.md");
      } finally {
        fs.rmSync(shortRootDir, { recursive: true, force: true });
      }

      // 3. Sharded verifier (long-path fixture): degrades to `Deep audit: code-review-expert`
      //    or omits Deep Audit cleanly while strictly staying <= 490 bytes.
      const degradedBase = fs.mkdtempSync("/tmp/ag-");
      try {
        // Target ctx_line length ~192 chars so `Deep audit: ~/.../SKILL.md` (62B)
        // overflows 490B and degrades to `Deep audit: code-review-expert` (30B).
        const padDir = path.join(degradedBase, "p".repeat(120));
        const degradedTaskRel = ".trellis/tasks/01-deg";
        const degradedTaskDir = path.join(padDir, degradedTaskRel);
        fs.mkdirSync(degradedTaskDir, { recursive: true });
        fs.writeFileSync(
          path.join(degradedTaskDir, "task.json"),
          JSON.stringify({ status: "in_progress" }),
          "utf-8",
        );
        fs.writeFileSync(
          path.join(degradedTaskDir, "check.jsonl"),
          `${JSON.stringify({ file: ".trellis/spec/check.md" })}\n`,
          "utf-8",
        );
        const degradedBrief = runProbe(installed.homeDir, padDir, degradedTaskRel, {
          action: "add",
          name: "verifier",
          tasks: ["a.ts", "b.ts"],
          brief: baseBrief,
        });
        const degradedOverhead =
          Buffer.byteLength(degradedBrief, "utf-8") -
          Buffer.byteLength(baseBrief, "utf-8");
        expect(degradedOverhead).toBeGreaterThan(0);
        expect(degradedOverhead).toBeLessThanOrEqual(490);
        expect(degradedBrief).toContain("Deep audit: code-review-expert");
        expect(degradedBrief).not.toContain("SKILL.md");

        // Even tighter budget (~225 char ctx_line): omits Deep Audit cleanly while still <= 490 bytes.
        const omitDir = path.join(degradedBase, "q".repeat(155));
        const omitTaskRel = ".trellis/tasks/01-om";
        const omitTaskDir = path.join(omitDir, omitTaskRel);
        fs.mkdirSync(omitTaskDir, { recursive: true });
        fs.writeFileSync(
          path.join(omitTaskDir, "task.json"),
          JSON.stringify({ status: "in_progress" }),
          "utf-8",
        );
        fs.writeFileSync(
          path.join(omitTaskDir, "check.jsonl"),
          `${JSON.stringify({ file: ".trellis/spec/check.md" })}\n`,
          "utf-8",
        );
        const omittedBrief = runProbe(installed.homeDir, omitDir, omitTaskRel, {
          action: "add",
          name: "verifier",
          tasks: ["a.ts", "b.ts"],
          brief: baseBrief,
        });
        const omittedOverhead =
          Buffer.byteLength(omittedBrief, "utf-8") -
          Buffer.byteLength(baseBrief, "utf-8");
        expect(omittedOverhead).toBeGreaterThan(0);
        expect(omittedOverhead).toBeLessThanOrEqual(490);
        expect(omittedBrief).toContain("<trellis-swarm-context>");
        expect(omittedBrief).toContain("<trellis-swarm-worker-guard>");
        expect(omittedBrief).not.toContain("Deep audit:");
      } finally {
        fs.rmSync(degradedBase, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
      fs.rmSync(installed.homeDir, { recursive: true, force: true });
      fs.rmSync(absent.homeDir, { recursive: true, force: true });
    }
  });

  it("workflow.md stays byte-identical to marketplace/workflows/native/workflow.md and passes strict validation with Deep Stack Audit flags", () => {
    const marketplaceWorkflow = fs.readFileSync(
      path.join(repoRoot, "marketplace", "workflows", "native", "workflow.md"),
      "utf-8",
    );
    expect(workflowMdTemplate).toBe(marketplaceWorkflow);

    for (const marker of [
      "Deep audit: skip",
      "Pass: final",
      "Deep audit: required",
      "Spec-Update Candidates",
      "Custom-Reference Candidates",
    ]) {
      expect(workflowMdTemplate).toContain(marker);
    }

    const res = validateWorkflowContent(workflowMdTemplate, {
      filename: ".trellis/workflow.md",
      installedPlatforms: ["claude", "cursor", "antigravity", "zcode", "codex"],
    });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.warnings).toEqual([]);

    const tmpWfDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-strict-"));
    try {
      fs.mkdirSync(path.join(tmpWfDir, ".trellis"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpWfDir, ".trellis", "workflow.md"),
        workflowMdTemplate,
        "utf-8",
      );
      vi.spyOn(process, "cwd").mockReturnValue(tmpWfDir);
      const strictReport = runValidateWorkflowCommand("native", {
        strict: true,
      });
      expect(strictReport.ok).toBe(true);
      expect(strictReport.results).toHaveLength(1);
      expect(strictReport.results[0].errors).toEqual([]);
      expect(strictReport.results[0].warnings).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      fs.rmSync(tmpWfDir, { recursive: true, force: true });
    }
  });
});
