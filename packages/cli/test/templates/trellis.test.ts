import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import {
  collectPlatformTemplates,
  PLATFORM_IDS,
} from "../../src/configurators/index.js";
import type { AITool } from "../../src/types/ai-tools.js";
import {
  scriptsInit,
  commonInit,
  commonPaths,
  commonDeveloper,
  commonGitContext,
  commonTaskQueue,
  commonTaskUtils,
  commonActiveTask,
  commonCliAdapter,
  getDeveloperScript,
  initDeveloperScript,
  taskScript,
  getContextScript,
  addSessionScript,
  workflowMdTemplate,
  gitignoreTemplate,
  getAllScripts,
  getAllAgents,
  implementAgentTemplate,
  checkAgentTemplate,
  configYamlTemplate,
} from "../../src/templates/trellis/index.js";

// =============================================================================
// Template Constants — module-level string exports
// =============================================================================

describe("trellis template constants", () => {
  const allTemplates = {
    scriptsInit,
    commonInit,
    commonPaths,
    commonDeveloper,
    commonGitContext,
    commonTaskQueue,
    commonTaskUtils,
    commonActiveTask,
    commonCliAdapter,
    getDeveloperScript,
    initDeveloperScript,
    taskScript,
    getContextScript,
    addSessionScript,
    workflowMdTemplate,
    gitignoreTemplate,
  };

  function inProgressBreadcrumb(): string {
    const inProgressMatch = /\[workflow-state:in_progress\]([\s\S]*?)\[\/workflow-state:in_progress\]/.exec(
      workflowMdTemplate,
    );
    if (!inProgressMatch) {
      throw new Error("in_progress breadcrumb block must exist in workflow.md");
    }
    return inProgressMatch[1];
  }

  function workflowStateBreadcrumb(status: string): string {
    const match = new RegExp(
      `\\[workflow-state:${status}\\]([\\s\\S]*?)\\[/workflow-state:${status}\\]`,
    ).exec(workflowMdTemplate);
    if (!match) {
      throw new Error(`${status} breadcrumb block must exist in workflow.md`);
    }
    return match[1];
  }

  function stepSection(step: string): string {
    const pattern = new RegExp(
      `#### ${step.replace(".", "\\.")}[^\\n]*\\n([\\s\\S]*?)(?=\\n#### |\\n### |$)`,
    );
    const match = pattern.exec(workflowMdTemplate);
    if (!match) {
      throw new Error(`workflow.md step ${step} must exist`);
    }
    return match[1];
  }

  function platformBlock(section: string, openingMarker: string): string {
    const normalizedSection = section.replace(/\r\n/g, "\n");
    const escaped = openingMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const closingMarker = openingMarker.replace("[", "[/");
    const escapedClosing = closingMarker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`${escaped}\\n([\\s\\S]*?)\\n${escapedClosing}`);
    const match = pattern.exec(normalizedSection);
    if (!match) {
      throw new Error(`workflow.md block ${openingMarker} must exist`);
    }
    return match[0];
  }

  it("all templates are non-empty strings", () => {
    for (const [name, content] of Object.entries(allTemplates)) {
      expect(content.length, `${name} should be non-empty`).toBeGreaterThan(0);
    }
  });

  it("Python scripts contain valid Python syntax indicators", () => {
    // scriptsInit (__init__.py) only has docstrings, so use scripts with actual code
    const pyScripts = [
      commonInit,
      commonPaths,
      commonActiveTask,
      getDeveloperScript,
      taskScript,
    ];
    for (const script of pyScripts) {
      expect(
        script.includes("import") ||
        script.includes("def ") ||
        script.includes("class ") ||
        script.includes("#"),
      ).toBe(true);
    }
  });

  it("scriptsInit is a Python docstring module", () => {
    expect(scriptsInit).toContain('"""');
  });

  it("workflowMdTemplate is markdown", () => {
    expect(workflowMdTemplate).toContain("#");
  });

  it("marketplace native workflow mirror matches the bundled workflow", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");
    const marketplaceNative = fs.readFileSync(
      path.join(repoRoot, "marketplace/workflows/native/workflow.md"),
      "utf-8",
    );
    expect(marketplaceNative).toBe(workflowMdTemplate);
  });

  it("marketplace TDD workflow planning breadcrumbs include behavior gates", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");
    const tddWorkflow = fs.readFileSync(
      path.join(repoRoot, "marketplace/workflows/tdd/workflow.md"),
      "utf-8",
    );
    const planning = /\[workflow-state:planning\]([\s\S]*?)\[\/workflow-state:planning\]/.exec(
      tddWorkflow,
    )?.[1];
    const planningInline = /\[workflow-state:planning-inline\]([\s\S]*?)\[\/workflow-state:planning-inline\]/.exec(
      tddWorkflow,
    )?.[1];

    for (const block of [planning, planningInline]) {
      expect(block).toContain("observable behavior slices");
      expect(block).toContain("public interface under test");
      expect(block).toContain("mock boundaries");
    }
  });

  it("[codex-native-subagents] workflow.md preserves the dispatch prompt for Codex native fallback", () => {
    // The in_progress breadcrumb instructs the main agent to prefix
    // dispatch prompts with "Active task: <path>". Codex uses native
    // SubagentStart context injection, but retains this child-side fallback
    // whenever a project hook is unavailable or untrusted.
    const block = inProgressBreadcrumb();
    expect(block).toContain("Active task:");
    expect(workflowMdTemplate).toContain("native Codex `SubagentStart`");
    expect(workflowMdTemplate).toContain("child-side pull fallback");
  });

  it("[codex-native-subagents] Codex uses the native hook implement block, while class-2 platforms stay pull-based", () => {
    const implement = stepSection("2.1");
    const hookAutoBlock = platformBlock(
      implement,
      "[Claude Code, Cursor, OpenCode, codex-sub-agent, CodeBuddy, Droid, Pi, ZCode, Snow, Oh My Pi, Antigravity]",
    );
    const pullBasedMarker =
      "[Gemini, Qoder, Copilot, Reasonix, Trae, Grok, Kimi Code]";
    const pullBasedBlock = platformBlock(implement, pullBasedMarker);

    const workflowLabelByPlatform: Partial<Record<AITool, string>> = {
      gemini: "Gemini",
      qoder: "Qoder",
      copilot: "Copilot",
      trae: "Trae",
      grok: "Grok",
      kimi: "Kimi Code",
    };
    // Pi templates keep a pull-based fallback, but workflow 2.1 routes Pi
    // through the extension-backed context path.
    const extensionBackedPreludeFallbackPlatforms = new Set<AITool>(["pi"]);
    // Codex retains a child-side prelude as a compatibility fallback, but
    // its primary workflow route is the native SubagentStart hook block.
    const nativePushPreludeFallbackPlatforms = new Set<AITool>(["codex"]);
    const generatedPullBasedLabels = PLATFORM_IDS.flatMap((id) => {
      if (
        extensionBackedPreludeFallbackPlatforms.has(id) ||
        nativePushPreludeFallbackPlatforms.has(id)
      ) {
        return [];
      }
      const templates = collectPlatformTemplates(id);
      const hasPullBasedPrelude =
        templates !== undefined &&
        [...templates.entries()].some(
          ([filePath, content]) =>
            /trellis-(implement|check)/.test(filePath) &&
            content.includes("Required: Load Trellis Context First"),
        );
      if (!hasPullBasedPrelude) {
        return [];
      }
      const label = workflowLabelByPlatform[id];
      expect(
        label,
        `${id} generates pull-based agent definitions but has no workflow marker mapping`,
      ).toBeDefined();
      return [label as string];
    });

    const pullBasedLabels = [...generatedPullBasedLabels, "Reasonix"];
    for (const label of pullBasedLabels) {
      expect(pullBasedBlock, `${label} must use pull-based 2.1 guidance`).toContain(
        label,
      );
      expect(
        hookAutoBlock,
        `${label} must not use hook/plugin auto-handles 2.1 guidance`,
      ).not.toContain(label);
    }
    expect(pullBasedBlock).toContain(
      "The pull-based sub-agent definition auto-handles the context load requirement",
    );
    expect(hookAutoBlock).toContain("codex-sub-agent");
    expect(hookAutoBlock).toContain("SubagentStart");
  });

  it("[codex-native-subagents] template mode helpers default to auto and fail invalid values closed to inline", () => {
    const scripts = getAllScripts();
    const config = scripts.get("common/config.py") ?? "";
    const workflowPhase = scripts.get("common/workflow_phase.py") ?? "";
    const taskStore = scripts.get("common/task_store.py") ?? "";

    expect(config).toContain('DEFAULT_CODEX_DISPATCH_MODE = "auto"');
    expect(config).toContain('if mode == "sub-agent":');
    expect(config).toContain('return "auto"');
    expect(config).toContain("using inline");
    expect(workflowPhase).toContain('mode = "auto"');
    expect(workflowPhase).toContain('return "codex-sub-agent" if mode == "auto" else "codex-inline"');
    expect(taskStore).toContain('get_codex_dispatch_mode(repo_root) == "auto"');
  });

  it("[issue-237] workflow.md in_progress breadcrumb self-exempts implement/check sub-agents", () => {
    // The in_progress breadcrumb may be injected into sub-agent turns on some
    // hosts, so its main-session dispatch guidance must not recursively apply
    // to a sub-agent that is already doing the requested work.
    const block = inProgressBreadcrumb();
    expect(block).toContain("Main-session default");
    expect(block).toContain("Sub-agent self-exemption");
    expect(block).toContain("already running as `trellis-implement`");
    expect(block).toContain("do NOT spawn another `trellis-implement`");
    expect(block).toContain("already running as `trellis-check`");
    expect(block).toContain("do NOT spawn another `trellis-check`");
    expect(block).toContain("main session only");
  });

  it("[issue-237] workflow.md Phase 2 dispatch steps require prompt recursion guards", () => {
    expect(workflowMdTemplate).toContain("**Dispatch prompt guard**");
    expect(workflowMdTemplate).toContain(
      "already the `trellis-implement` sub-agent",
    );
    expect(workflowMdTemplate).toContain(
      "not spawn another `trellis-implement` / `trellis-check`",
    );
    expect(workflowMdTemplate).toContain(
      "already the `trellis-check` sub-agent",
    );
    expect(workflowMdTemplate).toContain(
      "not spawn another `trellis-check` / `trellis-implement`",
    );
  });

  it("workflow.md documents parent child task tree responsibilities", () => {
    expect(workflowMdTemplate).toContain("### Parent / Child Task Trees");
    expect(workflowMdTemplate).toContain(
      "several independently verifiable deliverables",
    );
    expect(workflowMdTemplate).toContain(
      "Parent/child structure is not a dependency system",
    );
    expect(workflowMdTemplate).toContain("--parent <parent-dir>");
    expect(workflowMdTemplate).toContain("task.py add-subtask <parent> <child>");
    expect(workflowMdTemplate).toContain(
      "start the child that owns the next independently verifiable deliverable",
    );
  });

  it("workflow.md step 1.1 includes parent child split guidance", () => {
    const step = stepSection("1.1");
    expect(step).toContain("When considering a parent/child split");
    expect(step).toContain("Parent tasks own source requirements");
    expect(step).toContain("Child tasks own actual deliverables");
    expect(step).toContain(
      "Parent/child structure is not a dependency system",
    );
    expect(step).toContain("Do not start the parent unless");
  });

  it("workflow.md planning breadcrumbs mention parent child split guidance", () => {
    const planning = workflowStateBreadcrumb("planning");
    const planningInline = workflowStateBreadcrumb("planning-inline");
    for (const block of [planning, planningInline]) {
      expect(block).toContain("Multi-deliverable scope");
      expect(block).toContain("parent task plus independently verifiable child tasks");
      expect(block).toContain("not implied by tree position");
    }
  });

  it("workflow.md ships a task_error breadcrumb that repairs the existing task", () => {
    const taskError = workflowStateBreadcrumb("task_error");
    expect(taskError).toContain("Do not create or activate another task");
    expect(taskError).toContain("repair its task.json");
    expect(taskError).toContain("valid JSON object with a non-empty status");
  });

  it("all built-in and marketplace workflows carry a single non-empty [trellis-continuation] block", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");
    const workflows = [
      path.join(repoRoot, "packages/cli/src/templates/trellis/workflow.md"),
      path.join(repoRoot, "marketplace/workflows/native/workflow.md"),
      path.join(repoRoot, "marketplace/workflows/tdd/workflow.md"),
      path.join(
        repoRoot,
        "marketplace/workflows/channel-driven-subagent-dispatch/workflow.md",
      ),
      path.join(repoRoot, ".trellis/workflow.md"),
    ];

    for (const wfPath of workflows) {
      const content = fs.readFileSync(wfPath, "utf-8");
      const matches = [
        ...content.matchAll(
          /^\s*\[trellis-continuation\]\s*\n([\s\S]*?)\n\s*\[\/trellis-continuation\]\s*$/gm,
        ),
      ];
      expect(matches, `${wfPath} must have exactly one continuation block`).toHaveLength(1);
      expect(matches[0][1].trim().length, `${wfPath} continuation body must be non-empty`).toBeGreaterThan(0);
      expect(matches[0][1], `${wfPath} continuation must require exact CURRENT TASK binding`).toContain("CURRENT TASK");
    }

    // Dogfood workflow.md stays byte-identical to bundled native workflow
    expect(
      fs.readFileSync(path.join(repoRoot, ".trellis/workflow.md"), "utf-8"),
    ).toBe(workflowMdTemplate);

    // Step 1.4 explicitly restricts task.py start to the main session
    expect(stepSection("1.4")).toContain("main session only");
  });

  it("canonical start and continue entries are workflow-neutral and delegate to --mode continuation", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");
    const continueMd = fs.readFileSync(
      path.join(repoRoot, "packages/cli/src/templates/common/commands/continue.md"),
      "utf-8",
    );
    const startMd = fs.readFileSync(
      path.join(repoRoot, "packages/cli/src/templates/common/commands/start.md"),
      "utf-8",
    );
    const copilotStart = fs.readFileSync(
      path.join(repoRoot, "packages/cli/src/templates/copilot/prompts/start.prompt.md"),
      "utf-8",
    );

    expect(continueMd).toContain("no_current_task");
    for (const [label, content] of [
      ["common continue.md", continueMd],
      ["common start.md", startMd],
      ["copilot start.prompt.md", copilotStart],
    ] as const) {
      expect(content, label).toContain("get_context.py --mode continuation");
      expect(content, label).toContain("invalid_continuation_contract");
      expect(content, label).not.toContain("→ **2.2**");
      expect(content, label).not.toContain("→ **1.1**");
      expect(content, label).not.toContain("--step 2.1");
      expect(content, label).not.toContain(".trellis/workflow.md");
    }
  });

  it("all platform trellis-implement and trellis-check templates forbid task.py lifecycle commands", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");
    const templatesRoot = path.join(repoRoot, "packages/cli/src/templates");

    const agentFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (
          /^(trellis-)?(implement|check)\.(md|json|toml)$/.test(entry.name) &&
          (full.includes("/agents/") || full.includes("/droids/"))
        ) {
          agentFiles.push(full);
        }
      }
    };
    walk(templatesRoot);

    expect(agentFiles.length).toBeGreaterThanOrEqual(36);
    for (const file of agentFiles) {
      const raw = fs.readFileSync(file, "utf-8");
      const text = file.endsWith(".json")
        ? (JSON.parse(raw) as { prompt: string }).prompt
        : raw;
      expect(text, `${file} must forbid task.py create`).toContain("task.py create");
      expect(text, `${file} must forbid task.py start`).toContain("task.py start");
      expect(text, `${file} must forbid task.py finish`).toContain("task.py finish");
      expect(text, `${file} must forbid task.py archive`).toContain("task.py archive");
      expect(text, `${file} must not hardcode .trellis/workflow.md as workflow context`).not.toContain(
        "- `.trellis/workflow.md` - Project workflow",
      );

      if (/(?:^|\/)(?:trellis-)?implement\./.test(file)) {
        expect(text, `${file} must enforce Owning-Module discipline`).toMatch(
          /Owning-Module|owning module/i,
        );
        expect(text, `${file} must forbid imitating God classes`).toMatch(
          /God class/i,
        );
        expect(text, `${file} must include Deletion Test`).toContain(
          "Deletion Test",
        );
      } else {
        expect(text, `${file} must enforce Dual-Axis review`).toContain(
          "Dual-Axis",
        );
        expect(text, `${file} must include P0-P3 graded disposition`).toContain(
          "P0",
        );
        expect(text, `${file} must include P0-P3 graded disposition`).toContain(
          "P3",
        );
        expect(text, `${file} must include Deletion Test`).toContain(
          "Deletion Test",
        );
        expect(
          text,
          `${file} must forbid direct .trellis/spec/ edits during check`,
        ).toMatch(/(?:never|do not) edit `\.trellis\/spec\/` directly/i);
      }
    }
  });

  it("brainstorm, update-spec, and subagent context templates enforce v0.8.0-personal.1 contracts", () => {
    const repoRoot = fs.existsSync(path.join(process.cwd(), "marketplace"))
      ? process.cwd()
      : path.resolve(process.cwd(), "../..");

    for (const rel of [
      "packages/cli/src/templates/common/skills/brainstorm.md",
      "packages/cli/src/templates/copilot/prompts/brainstorm.prompt.md",
    ]) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
      expect(content, `${rel} must document frontier-batched 2–4 orthogonal questions`).toContain(
        "2–4 orthogonal questions",
      );
      expect(content, `${rel} must document Default Assumptions`).toContain(
        "Default Assumptions",
      );
      expect(content, `${rel} must include Deep Module & Seam Gate`).toContain(
        "Deep Module",
      );
      expect(content, `${rel} must include Deletion Test`).toContain(
        "Deletion Test",
      );
    }

    for (const rel of [
      "packages/cli/src/templates/common/skills/update-spec.md",
      "packages/cli/src/templates/copilot/prompts/update-spec.prompt.md",
    ]) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
      expect(
        content.split("\n").length,
        `${rel} must stay <= 200 lines`,
      ).toBeLessThanOrEqual(200);
      expect(content, `${rel} must include spec-check --drift`).toContain(
        "spec-check --drift",
      );
      expect(content, `${rel} must enforce 6-month durability filter`).toMatch(
        /6-Month.*Durability/i,
      );
      expect(content, `${rel} must enforce in-place superseding`).toMatch(
        /Supersede/i,
      );
      expect(content, `${rel} must have zero UTF-8 mojibake 'â'`).not.toContain(
        "â",
      );
    }

    for (const rel of [
      "packages/cli/src/templates/shared-hooks/inject-subagent-context.py",
      "packages/cli/src/templates/opencode/plugins/inject-subagent-context.js",
    ]) {
      const content = fs.readFileSync(path.join(repoRoot, rel), "utf-8");
      expect(content, `${rel} must include Owning-Module gate`).toContain(
        "Owning-Module",
      );
      expect(content, `${rel} must warn against God classes`).toMatch(
        /God class/i,
      );
      expect(content, `${rel} must include Dual-Axis review`).toContain(
        "Dual-Axis",
      );
      expect(content, `${rel} must include P0-P3 graded disposition`).toContain(
        "P0",
      );
      expect(content, `${rel} must include P0-P3 graded disposition`).toContain(
        "P3",
      );
      expect(
        content,
        `${rel} must forbid direct .trellis/spec/ edits during check`,
      ).toMatch(/edit[^\n]*\.trellis\/spec\/[^\n]*directly/i);
    }
  });

  it("gitignoreTemplate contains ignore patterns", () => {
    expect(gitignoreTemplate).toContain(".developer");
    expect(gitignoreTemplate).toContain("__pycache__");
  });
});

// =============================================================================
// getAllScripts — pure function assembling pre-loaded strings
// =============================================================================

describe("getAllScripts", () => {
  it("returns a Map", () => {
    const scripts = getAllScripts();
    expect(scripts).toBeInstanceOf(Map);
  });

  it("contains expected script entries", () => {
    const scripts = getAllScripts();
    expect(scripts.has("__init__.py")).toBe(true);
    expect(scripts.has("common/__init__.py")).toBe(true);
    expect(scripts.has("common/paths.py")).toBe(true);
    expect(scripts.has("common/active_task.py")).toBe(true);
    expect(scripts.has("task.py")).toBe(true);
    expect(scripts.has("get_developer.py")).toBe(true);
  });

  it("has at least one entry", () => {
    const scripts = getAllScripts();
    expect(scripts.size).toBeGreaterThan(0);
  });

  it("all values are non-empty strings", () => {
    const scripts = getAllScripts();
    for (const [key, value] of scripts) {
      expect(value.length, `${key} should be non-empty`).toBeGreaterThan(0);
    }
  });

  it("values match the exported constants", () => {
    const scripts = getAllScripts();
    expect(scripts.get("__init__.py")).toBe(scriptsInit);
    expect(scripts.get("common/__init__.py")).toBe(commonInit);
    expect(scripts.get("task.py")).toBe(taskScript);
  });

  it("does not contain multi_agent entries", () => {
    const scripts = getAllScripts();
    for (const [key] of scripts) {
      expect(key, `${key} should not be a multi_agent script`).not.toContain("multi_agent");
    }
  });
});

// =============================================================================
// getAllAgents — channel runtime agent definitions dispatched at init/update.
// agent-loader.ts loads `.trellis/agents/<name>.md` and requires `---` YAML
// frontmatter at the top with a flat `name: <name>` field. These tests pin the
// contract so a future template edit can't silently break channel spawn.
// =============================================================================

describe("getAllAgents", () => {
  it("ships implement and check agents", () => {
    const agents = getAllAgents();
    expect(agents.has("implement.md")).toBe(true);
    expect(agents.has("check.md")).toBe(true);
  });

  it("values match exported constants", () => {
    const agents = getAllAgents();
    expect(agents.get("implement.md")).toBe(implementAgentTemplate);
    expect(agents.get("check.md")).toBe(checkAgentTemplate);
  });

  it("each agent body starts with `---` frontmatter and a matching name field", () => {
    const agents = getAllAgents();
    for (const [file, content] of agents) {
      expect(content.startsWith("---\n"), `${file} must start with --- frontmatter`).toBe(true);
      // Frontmatter must close on a `---\n` line.
      const frontmatterClose = content.indexOf("\n---\n", 4);
      expect(frontmatterClose, `${file} must have a closing --- frontmatter line`).toBeGreaterThan(0);
      const frontmatter = content.slice(4, frontmatterClose);
      // The agent's `name:` field must match the file basename so
      // `trellis channel spawn --agent <name>` resolves correctly.
      const expectedName = file.replace(/\.md$/, "");
      const nameLine = frontmatter
        .split("\n")
        .find((line) => /^name\s*:/.test(line));
      expect(nameLine, `${file} must declare a name field`).toBeTruthy();
      expect(
        nameLine?.split(":")[1]?.trim(),
        `${file} name field should equal "${expectedName}"`,
      ).toBe(expectedName);
    }
  });
});

// =============================================================================
// config.yaml — context_injection section (issue #441)
// =============================================================================

describe("configYamlTemplate: context_injection section", () => {
  it("documents the context_injection block, fully commented out", () => {
    expect(configYamlTemplate).toContain("context_injection:");
    expect(configYamlTemplate).toContain("#   max_file_bytes: 32768");
    expect(configYamlTemplate).toContain("#   max_artifact_bytes: 65536");
    expect(configYamlTemplate).toContain("#   max_total_bytes: 131072");
    // Every context_injection line must be commented — the section ships
    // inert by default (matches the codex.dispatch_mode precedent).
    const lines = configYamlTemplate.split("\n");
    const start = lines.findIndex((l) => l.includes("context_injection:"));
    expect(start).toBeGreaterThan(-1);
    for (const line of lines.slice(start, start + 4)) {
      expect(line.trimStart().startsWith("#")).toBe(true);
    }
  });
});
