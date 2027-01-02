/**
 * Cross-runtime contract parity tests between:
 * - TypeScript: `packages/cli/src/utils/workflow-validator.ts` (`validateWorkflowContent`, `detectInstalledPlatforms`)
 * - Python: `packages/cli/src/templates/trellis/scripts/common/workflow_check.py` (`check_workflow_content`, `detect_installed_platforms`)
 *
 * Runs the entire shared matrix against Python in a single `python3` process
 * and asserts 100% parity on `(ok, sorted unique error codes, sorted unique warning codes,
 * issue severities, capabilities)` as well as platform detection.
 */

import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  detectInstalledPlatforms,
  generateMinimalWorkflowTemplate,
  validateWorkflowContent,
  type WorkflowCapabilities,
} from "../src/utils/workflow-validator.js";
import { workflowMdTemplate } from "../src/templates/trellis/index.js";

const PYTHON = process.platform === "win32" ? "python" : "python3";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PY_SCRIPTS_DIR = path.resolve(
  __dirname,
  "../src/templates/trellis/scripts",
);

interface ParityCase {
  name: string;
  content: string;
  filename?: string;
  installedPlatforms?: string[];
  expectedOk: boolean;
  expectedErrorCodes: string[];
  expectedWarningCodes: string[];
  expectedCapabilities: WorkflowCapabilities;
}

interface NormalizedReport {
  ok: boolean;
  errorCodes: string[];
  warningCodes: string[];
  errorSeverities: string[];
  warningSeverities: string[];
  capabilities: WorkflowCapabilities;
}

interface PythonBatchOutput {
  cases: Record<string, NormalizedReport>;
  platforms: Record<string, string[]>;
}

const DEFAULT_CAPS: WorkflowCapabilities = {
  require_context_manifests: true,
  require_branch_on_archive: true,
  subagents: true,
};

const MINIMAL_CAPS: WorkflowCapabilities = {
  require_context_manifests: false,
  require_branch_on_archive: false,
  subagents: false,
};

function buildStandardWorkflow(overrides?: {
  frontmatter?: string;
  inProgressBody?: string;
  step10Body?: string;
  step21Body?: string;
  continuationBody?: string;
}): string {
  const fm = overrides?.frontmatter ?? "";
  const inProgress =
    overrides?.inProgressBody ?? "Follow 2.1 -> finish in main session.";
  const step10 =
    overrides?.step10Body ?? "Run task.py create with --description.";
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

  return `${fm}# Parity Workflow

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
${step10}

## Phase 2: Execute

#### 2.1 Implement
${step21}

#### 2.2a Review
Review all changed worktrees.
`;
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function normalizeTsResult(
  res: ReturnType<typeof validateWorkflowContent>,
): NormalizedReport {
  return {
    ok: res.ok,
    errorCodes: uniqueSorted(res.errors.map((e) => e.code)),
    warningCodes: uniqueSorted(res.warnings.map((w) => w.code)),
    errorSeverities: uniqueSorted(res.errors.map((e) => e.severity)),
    warningSeverities: uniqueSorted(res.warnings.map((w) => w.severity)),
    capabilities: res.capabilities,
  };
}

const PARITY_MATRIX: ParityCase[] = [
  {
    name: "valid-native-template",
    content: workflowMdTemplate,
    filename: ".trellis/workflow.md",
    installedPlatforms: ["claude", "cursor", "antigravity", "zcode", "codex"],
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "valid-minimal-frontmatter",
    content: generateMinimalWorkflowTemplate("verify-only"),
    filename: ".trellis/workflows/verify-only.md",
    installedPlatforms: ["claude", "antigravity"],
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: [],
    expectedCapabilities: MINIMAL_CAPS,
  },
  {
    name: "w01-dotted-library-filename",
    content: buildStandardWorkflow(),
    filename: ".trellis/workflows/review-first.custom.md",
    expectedOk: false,
    expectedErrorCodes: ["W01"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w01-nested-library-subdir",
    content: buildStandardWorkflow(),
    filename: ".trellis/workflows/sub/foo.md",
    expectedOk: false,
    expectedErrorCodes: ["W01"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w02-missing-phase-index-h2-boundary",
    content: [
      "---",
      "require_context_manifests: false",
      "require_branch_on_archive: false",
      "subagents: false",
      "---",
      "# No Boundary",
      "",
      "## Phase Index",
      "",
      "### Phase 1: Plan",
      "- 1.0 Create task",
      "",
      "[workflow-state:no_task]",
      "Ask consent.",
      "[/workflow-state:no_task]",
      "[workflow-state:task_error]",
      "Repair task.json.",
      "[/workflow-state:task_error]",
      "[workflow-state:planning]",
      "Write prd.md.",
      "[/workflow-state:planning]",
      "[workflow-state:in_progress]",
      "Run step 1.0.",
      "[/workflow-state:in_progress]",
      "[trellis-continuation]",
      "Resume current task.",
      "[/trellis-continuation]",
      "",
      "#### 1.0 Create task",
      "Run task.py create.",
    ].join("\n"),
    expectedOk: false,
    expectedErrorCodes: ["W02"],
    expectedWarningCodes: [],
    expectedCapabilities: MINIMAL_CAPS,
  },
  {
    name: "w03-missing-required-state",
    content: buildStandardWorkflow().replace(
      /\[workflow-state:task_error\][\s\S]*?\[\/workflow-state:task_error\]\n/,
      "",
    ),
    expectedOk: false,
    expectedErrorCodes: ["W03"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w03-malformed-bare-state-marker",
    content: `${buildStandardWorkflow()}\n[workflow-state]\n`,
    expectedOk: false,
    expectedErrorCodes: ["W03"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w03-malformed-trailing-state-marker",
    content: `${buildStandardWorkflow()}\n[workflow-state:extra] trailing\n`,
    expectedOk: false,
    expectedErrorCodes: ["W03"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w03-unclosed-state-block",
    content: buildStandardWorkflow().replace(
      "[/workflow-state:in_progress-inline]",
      "",
    ),
    expectedOk: false,
    expectedErrorCodes: ["W03"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w04-missing-continuation",
    content: buildStandardWorkflow().replace(
      /\[trellis-continuation\][\s\S]*?\[\/trellis-continuation\]/,
      "",
    ),
    expectedOk: false,
    expectedErrorCodes: ["W04"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w04-duplicate-continuation",
    content: `${buildStandardWorkflow()}\n[trellis-continuation]\nDuplicate block.\n[/trellis-continuation]\n`,
    expectedOk: false,
    expectedErrorCodes: ["W04"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w04-nested-continuation",
    content: buildStandardWorkflow({
      continuationBody: [
        "Outer line.",
        "[trellis-continuation]",
        "Inner line.",
        "[/trellis-continuation]",
      ].join("\n"),
    }),
    expectedOk: false,
    expectedErrorCodes: ["W04"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w05-missing-body-step",
    content: buildStandardWorkflow().replace(/#### 2\.2a Review[\s\S]*$/, ""),
    expectedOk: false,
    expectedErrorCodes: ["W05"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w05-orphan-body-step",
    content: `${buildStandardWorkflow()}\n#### 2.9 Orphan\nOrphan instructions.\n`,
    expectedOk: false,
    expectedErrorCodes: ["W05"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w05-duplicate-body-step",
    content: `${buildStandardWorkflow()}\n#### 1.0 Create task (duplicate)\nDuplicate step body.\n`,
    expectedOk: false,
    expectedErrorCodes: ["W05"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w05-invalid-step-id-heading-and-bullet",
    content: buildStandardWorkflow()
      .replace("- 1.0 Create task", "- 1.0 Create task\n- 1A.1 Invalid bullet")
      .concat("\n#### 1.1ab Invalid heading\nBad step id.\n"),
    expectedOk: false,
    expectedErrorCodes: ["W05"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w06-unbalanced-platform-marker",
    content: buildStandardWorkflow({
      step21Body: [
        "[Claude Code, Cursor]",
        "Dispatch implement.",
        "[/Claude Code]",
      ].join("\n"),
    }),
    installedPlatforms: ["claude", "snow"],
    expectedOk: false,
    expectedErrorCodes: ["W06"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w06-missing-installed-platform-coverage",
    content: buildStandardWorkflow(),
    installedPlatforms: ["claude", "snow"],
    expectedOk: false,
    expectedErrorCodes: ["W06"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w06-fenced-platform-markers-ignored",
    content: buildStandardWorkflow({
      step21Body: [
        "Documentation example:",
        "",
        "```markdown",
        "[Claude Code]",
        "Example inside fenced code block.",
        "[/Claude Code]",
        "```",
      ].join("\n"),
    }),
    installedPlatforms: ["claude", "snow"],
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w08-soft-warning-1001-chars",
    content: buildStandardWorkflow({ inProgressBody: "x".repeat(1001) }),
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: ["W08"],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w08-hard-error-2001-chars",
    content: buildStandardWorkflow({ inProgressBody: "x".repeat(2001) }),
    expectedOk: false,
    expectedErrorCodes: ["W08"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "inline-and-multiline-html-comment-masking",
    content: buildStandardWorkflow({
      step10Body: [
        "<!-- [workflow-state:commented] -->",
        "Run task.py create <!-- [Claude Code] --> with --description.",
        "Notes <!-- start inline comment",
        "[workflow-state:broken]",
        "-->",
      ].join("\n"),
    }),
    installedPlatforms: ["claude", "cursor"],
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w02-missing-boundary-with-body-steps-inside-phase-index",
    content: [
      "---",
      "subagents: false",
      "---",
      "## Phase Index",
      "### Phase 1: Plan",
      "- 1.0 Create",
      "[workflow-state:no_task]",
      "Ask consent.",
      "[/workflow-state:no_task]",
      "[workflow-state:task_error]",
      "Repair task.json.",
      "[/workflow-state:task_error]",
      "[workflow-state:planning]",
      "Write prd.md.",
      "[/workflow-state:planning]",
      "[workflow-state:in_progress]",
      "Implement.",
      "[/workflow-state:in_progress]",
      "[trellis-continuation]",
      "Resume.",
      "[/trellis-continuation]",
      "#### 1.0 Create",
      "Run create.",
      "#### 1.0 Create duplicate",
      "Duplicate body.",
    ].join("\n"),
    expectedOk: false,
    expectedErrorCodes: ["W02", "W05"],
    expectedWarningCodes: [],
    expectedCapabilities: {
      require_context_manifests: true,
      require_branch_on_archive: true,
      subagents: false,
    },
  },
  {
    name: "fenced-markers-and-headings-ignored-in-single-pass",
    content: buildStandardWorkflow({
      step10Body: [
        "Run task.py create.",
        "```markdown",
        "## Fake Heading",
        "[workflow-state:fake]",
        "[trellis-continuation]",
        "#### 9.9 Fake Step",
        "[Claude Code]",
        "```",
      ].join("\n"),
    }),
    installedPlatforms: ["claude", "cursor"],
    expectedOk: true,
    expectedErrorCodes: [],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
  {
    name: "w04-empty-first-block-plus-duplicate-continuation",
    content: buildStandardWorkflow({ continuationBody: "   " }).concat(
      "\n[trellis-continuation]\nSecond block.\n[/trellis-continuation]\n",
    ),
    expectedOk: false,
    expectedErrorCodes: ["W04"],
    expectedWarningCodes: [],
    expectedCapabilities: DEFAULT_CAPS,
  },
];

function runPythonBatch(
  cases: ParityCase[],
  platformDirs: Record<string, string>,
): PythonBatchOutput {
  const pyRunner = `
import json, sys
from pathlib import Path

scripts_dir = sys.argv[1]
sys.path.insert(0, scripts_dir)
from common.workflow_check import check_workflow_content, detect_installed_platforms

payload = json.loads(sys.stdin.read())
out_cases = {}
for item in payload["cases"]:
    res = check_workflow_content(
        item["content"],
        filename=item.get("filename"),
        installed_platforms=item.get("installedPlatforms"),
    )
    out_cases[item["name"]] = {
        "ok": res["ok"],
        "errorCodes": sorted({e["code"] for e in res["errors"]}),
        "warningCodes": sorted({w["code"] for w in res["warnings"]}),
        "errorSeverities": sorted({e["severity"] for e in res["errors"]}),
        "warningSeverities": sorted({w["severity"] for w in res["warnings"]}),
        "capabilities": res["capabilities"],
    }

out_platforms = {}
for name, dir_path in payload["platformDirs"].items():
    out_platforms[name] = detect_installed_platforms(Path(dir_path))

print(json.dumps({"cases": out_cases, "platforms": out_platforms}))
`;

  const stdout = execFileSync(PYTHON, ["-c", pyRunner, PY_SCRIPTS_DIR], {
    input: JSON.stringify({
      cases: cases.map((c) => ({
        name: c.name,
        content: c.content,
        filename: c.filename,
        installedPlatforms: c.installedPlatforms,
      })),
      platformDirs,
    }),
    encoding: "utf-8",
  });

  return JSON.parse(stdout) as PythonBatchOutput;
}

describe("workflow validator cross-runtime contract parity (TS <-> Python)", () => {
  it("matches 100% across the entire 25-case contract matrix and platform detection", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-parity-"));
    const platformDirs: Record<string, string> = {};

    const mkPlatCase = (name: string, setup: (dir: string) => void): void => {
      const dir = path.join(tmpRoot, name);
      fs.mkdirSync(dir, { recursive: true });
      setup(dir);
      platformDirs[name] = dir;
    };

    try {
      mkPlatCase("dot-agent", (d) =>
        fs.mkdirSync(path.join(d, ".agent"), { recursive: true }),
      );
      mkPlatCase("dot-agents-hooks-json", (d) => {
        fs.mkdirSync(path.join(d, ".agents"), { recursive: true });
        fs.writeFileSync(path.join(d, ".agents", "hooks.json"), "{}", "utf-8");
      });
      mkPlatCase("dot-agents-hooks-dir", (d) =>
        fs.mkdirSync(path.join(d, ".agents", "hooks"), { recursive: true }),
      );
      mkPlatCase("dot-agents-agents-dir", (d) =>
        fs.mkdirSync(path.join(d, ".agents", "agents"), { recursive: true }),
      );
      mkPlatCase("bare-dot-agents", (d) =>
        fs.mkdirSync(path.join(d, ".agents"), { recursive: true }),
      );
      mkPlatCase("shared-agents-with-codex", (d) => {
        fs.mkdirSync(path.join(d, ".agents", "skills"), { recursive: true });
        fs.mkdirSync(path.join(d, ".codex"), { recursive: true });
      });

      const pyBatch = runPythonBatch(PARITY_MATRIX, platformDirs);

      for (const tc of PARITY_MATRIX) {
        const tsNormalized = normalizeTsResult(
          validateWorkflowContent(tc.content, {
            filename: tc.filename,
            installedPlatforms: tc.installedPlatforms,
          }),
        );
        const pyNormalized = pyBatch.cases[tc.name];

        // 1. Assert TS meets the locked contract expectations
        expect(tsNormalized.ok, `[${tc.name}] TS ok`).toBe(tc.expectedOk);
        expect(tsNormalized.errorCodes, `[${tc.name}] TS errorCodes`).toEqual(
          tc.expectedErrorCodes,
        );
        expect(
          tsNormalized.warningCodes,
          `[${tc.name}] TS warningCodes`,
        ).toEqual(tc.expectedWarningCodes);
        expect(
          tsNormalized.capabilities,
          `[${tc.name}] TS capabilities`,
        ).toEqual(tc.expectedCapabilities);

        if (tsNormalized.errorCodes.length > 0) {
          expect(
            tsNormalized.errorSeverities,
            `[${tc.name}] TS error severity`,
          ).toEqual(["error"]);
        }
        if (tsNormalized.warningCodes.length > 0) {
          expect(
            tsNormalized.warningSeverities,
            `[${tc.name}] TS warning severity`,
          ).toEqual(["warning"]);
        }

        // 2. Assert Python matches TS 100% on (ok, errorCodes, warningCodes, severities, capabilities)
        expect(pyNormalized, `[${tc.name}] Python <-> TS parity`).toEqual(
          tsNormalized,
        );
      }

      // 3. Assert installed platform detection parity (including all Antigravity variants)
      for (const [name, dir] of Object.entries(platformDirs)) {
        const tsPlatforms = detectInstalledPlatforms(dir);
        const pyPlatforms = pyBatch.platforms[name];
        expect(pyPlatforms, `[platform:${name}] Python <-> TS parity`).toEqual(
          tsPlatforms,
        );
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
