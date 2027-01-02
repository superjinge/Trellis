import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import ts from "typescript";

import { collectCodexTemplates } from "../src/configurators/codex.js";
import { configurePlatform } from "../src/configurators/index.js";
import { getExtensionTemplate as getOmpExtensionTemplate } from "../src/templates/omp/index.js";
import { getExtensionTemplate as getPiExtensionTemplate } from "../src/templates/pi/index.js";

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";
const REPO_ROOT = path.resolve(__dirname, "../../..");
const TEMPLATES_ROOT = path.join(REPO_ROOT, "packages/cli/src/templates");

function buildValidWorkflow(opts?: {
  tag?: string;
  frontmatter?: string;
  phase1Heading?: string;
  subagents?: boolean;
}): string {
  const tag = opts?.tag ?? "CUSTOM";
  const phase1Heading = opts?.phase1Heading ?? "## Phase 1: Verify";
  const subagents = opts?.subagents ?? true;
  const fm = opts?.frontmatter ? `---\n${opts.frontmatter.trim()}\n---\n\n` : "";
  const inlineBlocks = subagents
    ? [
        "[workflow-state:planning-inline]",
        `PLANNING_INLINE_${tag}`,
        "[/workflow-state:planning-inline]",
        "",
        "[workflow-state:in_progress-inline]",
        `IN_PROGRESS_INLINE_${tag}`,
        "[/workflow-state:in_progress-inline]",
        "",
      ]
    : [];

  return (
    fm +
    [
      `# Workflow ${tag}`,
      "",
      "## Phase Index",
      "",
      "```markdown",
      "## Ignored Heading Inside Fence",
      "```",
      "",
      "[workflow-state:no_task]",
      `NO_TASK_${tag}`,
      "[/workflow-state:no_task]",
      "",
      "[workflow-state:task_error]",
      `TASK_ERROR_${tag}`,
      "[/workflow-state:task_error]",
      "",
      "### Phase 1: Verify",
      `- 1.0 Start ${tag} \`[required · once]\``,
      "",
      "[workflow-state:planning]",
      `PLANNING_${tag}`,
      "[/workflow-state:planning]",
      "",
      "[workflow-state:in_progress]",
      `IN_PROGRESS_${tag}`,
      "[/workflow-state:in_progress]",
      "",
      ...inlineBlocks,
      "[trellis-continuation]",
      `CONTINUE_${tag}`,
      "[/trellis-continuation]",
      "",
      phase1Heading,
      "",
      `#### 1.0 Start ${tag}`,
      `STEP_1_0_BODY_SECRET_${tag}`,
      "",
    ].join("\n")
  );
}

function copyTrellisFixture(tmpDir: string): void {
  fs.cpSync(
    path.join(TEMPLATES_ROOT, "trellis"),
    path.join(tmpDir, ".trellis"),
    { recursive: true },
  );
  fs.writeFileSync(path.join(tmpDir, ".trellis", ".developer"), "name=tester\n");
}

function cleanEnv(): NodeJS.ProcessEnv {
  const stripped = new Set([
    "TRELLIS_CONTEXT_ID",
    "TRELLIS_HOOKS",
    "TRELLIS_DISABLE_HOOKS",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "CURSOR_CONVERSATION_ID",
    "CURSOR_CONVERSATIONID",
    "DSH_SESSION_ID",
    "SNOW_SESSION_ID",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !stripped.has(k)),
  );
}

describe("workflow hooks, write guardrails, and cross-platform convergence", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-guard-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // 1. Antigravity PreInvocation sub-agent infinite injection bug fix
  // -------------------------------------------------------------------------
  it("deduplicates Antigravity PreInvocation for sub-agents without USER_INPUT or lastUserInput", async () => {
    await configurePlatform("antigravity", tmpDir);
    copyTrellisFixture(tmpDir);

    const hookPath = path.join(
      tmpDir,
      ".agents",
      "hooks",
      "inject-workflow-state.py",
    );
    const subagentConvId = "agy-browser-subagent-001";
    const payload = JSON.stringify({
      conversationId: subagentConvId,
      workspacePaths: [tmpDir],
      cwd: tmpDir,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      initialNumSteps: 5,
    });

    // First call injects once.
    const first = JSON.parse(
      execFileSync(PYTHON_CMD, [hookPath], {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv(),
        input: payload,
        encoding: "utf-8",
      }),
    ) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };
    expect(first.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "Status: no_task",
    );

    // Subsequent tool-loop steps with no USER_INPUT / lastUserInput must deduplicate.
    for (let step = 2; step <= 5; step++) {
      const repeat = JSON.parse(
        execFileSync(PYTHON_CMD, [hookPath], {
          cwd: path.join(tmpDir, ".agents"),
          env: cleanEnv(),
          input: JSON.stringify({
            conversationId: subagentConvId,
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            hookEventName: "PreInvocation",
            invocationNum: step,
            initialNumSteps: step * 10,
          }),
          encoding: "utf-8",
        }),
      );
      expect(repeat).toEqual({});
    }

    // If workflow state genuinely changes mid-session, re-inject once then dedup again.
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-25-sub");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "12-25-sub", title: "Sub", status: "planning" }),
    );
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `antigravity_${subagentConvId}.json`),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-sub" }),
    );

    const changed = JSON.parse(
      execFileSync(PYTHON_CMD, [hookPath], {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv(),
        input: JSON.stringify({
          conversationId: subagentConvId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreInvocation",
          invocationNum: 6,
          initialNumSteps: 60,
        }),
        encoding: "utf-8",
      }),
    ) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };
    expect(changed.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "Task: 12-25-sub (planning)",
    );

    const afterChangeRepeat = JSON.parse(
      execFileSync(PYTHON_CMD, [hookPath], {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv(),
        input: JSON.stringify({
          conversationId: subagentConvId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreInvocation",
          invocationNum: 7,
          initialNumSteps: 70,
        }),
        encoding: "utf-8",
      }),
    );
    expect(afterChangeRepeat).toEqual({});
  });

  // -------------------------------------------------------------------------
  // 2. Shell-ticket whitelist includes `task.py workflow`
  // -------------------------------------------------------------------------
  it("writes a pre-shell ticket for `task.py workflow <id>` and `--clear`", async () => {
    await configurePlatform("antigravity", tmpDir);
    copyTrellisFixture(tmpDir);

    const hookPath = path.join(
      tmpDir,
      ".agents",
      "hooks",
      "inject-shell-session-context.py",
    );
    const out = execFileSync(PYTHON_CMD, [hookPath], {
      cwd: path.join(tmpDir, ".agents"),
      env: cleanEnv(),
      input: JSON.stringify({
        conversationId: "conv-wf-ticket",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-wf-1",
          name: "run_command",
          args: {
            CommandLine: "python3 ./.trellis/scripts/task.py workflow verify-only",
          },
        },
      }),
      encoding: "utf-8",
    });
    expect(JSON.parse(out)).toEqual({ decision: "ask" });

    const ticketDir = path.join(tmpDir, ".trellis", ".runtime", "shell-tickets");
    const files = fs.readdirSync(ticketDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const ticket = JSON.parse(
      fs.readFileSync(path.join(ticketDir, files[0] ?? ""), "utf-8"),
    ) as { subcommands: { name: string }[] };
    expect(ticket.subcommands).toEqual([{ name: "workflow" }]);
  });

  // -------------------------------------------------------------------------
  // 3. Remove hardcoded `## Phase 1: Plan` boundary across all SessionStart hooks
  // -------------------------------------------------------------------------
  it("truncates Phase Index at any `## ` heading (not only `## Phase 1: Plan`) across shared/codex/copilot/opencode", async () => {
    copyTrellisFixture(tmpDir);
    const customWf = buildValidWorkflow({
      tag: "VERIFY",
      phase1Heading: "## Phase 1: Verify Only",
      frontmatter: "require_context_manifests: false\nrequire_branch_on_archive: false\nsubagents: false",
      subagents: false,
    });
    fs.writeFileSync(path.join(tmpDir, ".trellis", "workflow.md"), customWf);

    // Shared session-start.py
    const sharedHook = path.join(TEMPLATES_ROOT, "shared-hooks", "session-start.py");
    const sharedOut = JSON.parse(
      execFileSync(PYTHON_CMD, [sharedHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s-shared" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    const sharedCtx = sharedOut.hookSpecificOutput.additionalContext;
    expect(sharedCtx).toContain("### Phase 1: Verify");
    expect(sharedCtx).toContain("## Ignored Heading Inside Fence");
    expect(sharedCtx).not.toContain("STEP_1_0_BODY_SECRET_VERIFY");

    // Codex session-start.py
    const codexHook = path.join(TEMPLATES_ROOT, "codex", "hooks", "session-start.py");
    const codexOut = JSON.parse(
      execFileSync(PYTHON_CMD, [codexHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s-codex" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    expect(codexOut.hookSpecificOutput.additionalContext).toContain("### Phase 1: Verify");
    expect(codexOut.hookSpecificOutput.additionalContext).not.toContain(
      "STEP_1_0_BODY_SECRET_VERIFY",
    );

    // Copilot session-start.py
    const copilotHook = path.join(TEMPLATES_ROOT, "copilot", "hooks", "session-start.py");
    const copilotOut = JSON.parse(
      execFileSync(PYTHON_CMD, [copilotHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s-copilot" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    expect(copilotOut.hookSpecificOutput.additionalContext).toContain("### Phase 1: Verify");
    expect(copilotOut.hookSpecificOutput.additionalContext).not.toContain(
      "STEP_1_0_BODY_SECRET_VERIFY",
    );

    // OpenCode session-utils.js
    const opencodeDir = path.join(tmpDir, ".opencode");
    fs.cpSync(path.join(TEMPLATES_ROOT, "opencode"), opencodeDir, { recursive: true });
    const sessionUtilsUrl = pathToFileURL(
      path.join(opencodeDir, "lib", "session-utils.js"),
    ).href;
    const contextModUrl = pathToFileURL(
      path.join(opencodeDir, "lib", "trellis-context.js"),
    ).href;
    const { buildSessionContext } = (await import(sessionUtilsUrl)) as {
      buildSessionContext: (ctx: unknown, dir: string, input: unknown) => string;
    };
    const { TrellisContext } = (await import(contextModUrl)) as {
      TrellisContext: new (dir: string) => unknown;
    };
    const ocCtx = buildSessionContext(new TrellisContext(tmpDir), tmpDir, {
      sessionID: "s-oc",
    });
    expect(ocCtx).toContain("### Phase 1: Verify");
    expect(ocCtx).not.toContain("STEP_1_0_BODY_SECRET_VERIFY");
  });

  // -------------------------------------------------------------------------
  // 4. Runtime loud-fail + capability awareness (both fallback & workflow_check)
  // -------------------------------------------------------------------------
  it("surfaces loud config/contract alerts and honors frontmatter capabilities in session-start and inject-workflow-state", () => {
    copyTrellisFixture(tmpDir);

    // Create a minimal verify-only variant with capabilities disabled and missing `planning` tag
    const wfDir = path.join(tmpDir, ".trellis", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(wfDir, "verify-only.md"),
      [
        "---",
        "require_context_manifests: false",
        "require_branch_on_archive: false",
        "subagents: false",
        "---",
        "",
        "## Phase Index",
        "",
        "[workflow-state:no_task]",
        "Verify no task.",
        "[/workflow-state:no_task]",
        "",
        "### Phase 1: Scope",
        "- 1.0 Scope check",
        "",
        "[trellis-continuation]",
        "Resume verify.",
        "[/trellis-continuation]",
        "",
        "## Phase 1: Scope",
        "",
        "#### 1.0 Scope check",
        "Run verification.",
        "",
      ].join("\n"),
    );

    // Configure an invalid default_workflow in config.yaml to trigger [!WORKFLOW-CONFIG-ERROR]
    fs.appendFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "\ndefault_workflow: missing-wf\n",
    );

    // Create a planning task pinned to verify-only with prd.md only (no design.md / jsonl)
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-25-verify");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({
        id: "12-25-verify",
        title: "Verify Only",
        status: "planning",
        workflow: "verify-only",
      }),
    );
    fs.writeFileSync(path.join(taskDir, "prd.md"), "# Verify PRD\n");
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "session_s1.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-verify" }),
    );

    // 4a. Test real common/workflow_selection + common/workflow_check integration
    // Copy hooks into tmpDir/.claude/hooks so host paths containing `.gemini`
    // (e.g. worktree directories) never skew platform detection.
    const claudeHooksDir = path.join(tmpDir, ".claude", "hooks");
    fs.mkdirSync(claudeHooksDir, { recursive: true });
    const ssHook = path.join(claudeHooksDir, "session-start.py");
    const wsHook = path.join(claudeHooksDir, "inject-workflow-state.py");
    fs.copyFileSync(
      path.join(TEMPLATES_ROOT, "shared-hooks", "_hook_runtime.py"),
      path.join(claudeHooksDir, "_hook_runtime.py"),
    );
    fs.copyFileSync(
      path.join(TEMPLATES_ROOT, "shared-hooks", "session-start.py"),
      ssHook,
    );
    fs.copyFileSync(
      path.join(TEMPLATES_ROOT, "shared-hooks", "inject-workflow-state.py"),
      wsHook,
    );
    fs.writeFileSync(
      path.join(sessionsDir, "claude_s1.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-verify" }),
    );
    const ssOut = JSON.parse(
      execFileSync(PYTHON_CMD, [ssHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s1" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    const ssText = ssOut.hookSpecificOutput.additionalContext;
    expect(ssText).toContain("[!WORKFLOW-CONFIG-ERROR]");
    expect(ssText).toContain("missing-wf");
    expect(ssText).toContain("[!WORKFLOW-CONTRACT-ERROR]");
    expect(ssText).toContain("W03");
    expect(ssText).toContain("require_context_manifests: false");
    expect(ssText).not.toContain("complex task must add design.md");
    expect(ssText).not.toContain("implement.jsonl");

    const wsOut = JSON.parse(
      execFileSync(PYTHON_CMD, [wsHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s1" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    const wsText = wsOut.hookSpecificOutput.additionalContext;
    expect(wsText).toContain("[!WORKFLOW-CONFIG-ERROR]");
    expect(wsText).toContain("[!WORKFLOW-CONTRACT-ERROR]");
    expect(wsText).toContain("W03");
    expect(wsText).toContain(
      "[WORKFLOW CONTRACT BROKEN] .trellis/workflows/verify-only.md is missing [workflow-state:planning]",
    );
    expect(wsText).toContain(
      "python3 ./.trellis/scripts/task.py workflow-check verify-only",
    );

    // Completed status with require_branch_on_archive: false does not reference Phase 3.4
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({
        id: "12-25-verify",
        title: "Verify Only",
        status: "completed",
        workflow: "verify-only",
      }),
    );
    const ssCompleted = JSON.parse(
      execFileSync(PYTHON_CMD, [ssHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s1" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    expect(ssCompleted.hookSpecificOutput.additionalContext).not.toContain(
      "Phase 3.4",
    );

    // P1-6: Stale session pointer (missing task directory) must suggest `task.py finish`,
    // NEVER misreport [WORKFLOW CONTRACT BROKEN]
    fs.rmSync(taskDir, { recursive: true, force: true });
    const wsStale = JSON.parse(
      execFileSync(PYTHON_CMD, [wsHook], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({ cwd: tmpDir, session_id: "s1" }),
        encoding: "utf-8",
      }),
    ) as { hookSpecificOutput: { additionalContext: string } };
    const staleCtx = wsStale.hookSpecificOutput.additionalContext;
    expect(staleCtx).toContain("task.py finish");
    expect(staleCtx).not.toContain("[WORKFLOW CONTRACT BROKEN]");
  });

  // -------------------------------------------------------------------------
  // 5. PreToolUse write guardrail (`guard-workflow-write.py`)
  // -------------------------------------------------------------------------
  it("guards workflow files and default selectors on both Antigravity and Claude Code", async () => {
    await configurePlatform("antigravity", tmpDir);
    await configurePlatform("claude-code", tmpDir);
    copyTrellisFixture(tmpDir);

    const agyGuard = path.join(
      tmpDir,
      ".agents",
      "hooks",
      "guard-workflow-write.py",
    );
    const claudeGuard = path.join(
      tmpDir,
      ".claude",
      "hooks",
      "guard-workflow-write.py",
    );
    expect(fs.existsSync(agyGuard)).toBe(true);
    expect(fs.existsSync(claudeGuard)).toBe(true);

    const runAgy = (args: Record<string, unknown>, toolName = "write_file") =>
      JSON.parse(
        execFileSync(PYTHON_CMD, [agyGuard], {
          cwd: path.join(tmpDir, ".agents"),
          env: cleanEnv(),
          input: JSON.stringify({
            conversationId: "conv-guard",
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            hookEventName: "PreToolUse",
            toolCall: { id: "tc-1", name: toolName, args },
          }),
          encoding: "utf-8",
        }),
      ) as { decision: string; reason?: string };

    const runClaude = (toolInput: Record<string, unknown>, toolName = "Write") => {
      const stdout = execFileSync(PYTHON_CMD, [claudeGuard], {
        cwd: tmpDir,
        env: cleanEnv(),
        input: JSON.stringify({
          session_id: "claude-guard",
          cwd: tmpDir,
          hook_event_name: "PreToolUse",
          tool_name: toolName,
          tool_input: toolInput,
        }),
        encoding: "utf-8",
      }).trim();
      return stdout
        ? (JSON.parse(stdout) as {
            hookSpecificOutput: {
              hookEventName: string;
              permissionDecision: string;
              permissionDecisionReason: string;
            };
          })
        : null;
    };

    // 5a. Non-target file -> fast noop
    expect(
      runAgy({ Path: path.join(tmpDir, "src", "app.ts"), Content: "x" }),
    ).toEqual({ decision: "ask" });
    expect(
      runClaude({ file_path: path.join(tmpDir, "src", "app.ts"), content: "x" }),
    ).toBeNull();

    // 5b. Hash-tracked .trellis/workflow.md:
    //     - broken contract -> deny immediately (do NOT soften to ask)
    //     - valid contract -> ask guiding to variants
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".template-hashes.json"),
      JSON.stringify({ files: { ".trellis/workflow.md": "abc123" } }),
    );
    const agyWfMdBroken = runAgy({
      Path: path.join(tmpDir, ".trellis", "workflow.md"),
      Content: "# edited broken",
    });
    expect(agyWfMdBroken.decision).toBe("deny");
    expect(agyWfMdBroken.reason).toContain("W02");

    const claudeWfMdBroken = runClaude({
      file_path: path.join(tmpDir, ".trellis", "workflow.md"),
      content: "# edited broken",
    });
    expect(claudeWfMdBroken?.hookSpecificOutput.permissionDecision).toBe("deny");

    const validWorkflowMd = buildValidWorkflow({ tag: "GLOBAL_VALID" });
    // P0-1: Antigravity confirmation gate emits `force_ask` (never soft `ask`)
    const agyWfMd = runAgy({
      Path: path.join(tmpDir, ".trellis", "workflow.md"),
      Content: validWorkflowMd,
    });
    expect(agyWfMd.decision).toBe("force_ask");
    expect(agyWfMd.reason).toContain("trellis workflow create");

    const claudeWfMd = runClaude({
      file_path: path.join(tmpDir, ".trellis", "workflow.md"),
      content: validWorkflowMd,
    });
    expect(claudeWfMd?.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(claudeWfMd?.hookSpecificOutput.permissionDecisionReason).toContain(
      "trellis workflow create",
    );

    // 5c. .trellis/workflows/review-first.custom.md -> deny (W01)
    const customDot = runAgy({
      Path: path.join(tmpDir, ".trellis", "workflows", "review-first.custom.md"),
      Content: buildValidWorkflow(),
    });
    expect(customDot.decision).toBe("deny");
    expect(customDot.reason).toContain("W01");

    const claudeCustomDot = runClaude({
      file_path: path.join(
        tmpDir,
        ".trellis",
        "workflows",
        "review-first.custom.md",
      ),
      content: buildValidWorkflow(),
    });
    expect(claudeCustomDot?.hookSpecificOutput.permissionDecision).toBe("deny");

    // 5d. Broken workflow content (missing [trellis-continuation] / required states) -> deny
    const brokenWf = runClaude({
      file_path: path.join(tmpDir, ".trellis", "workflows", "broken.md"),
      content: "## Phase Index\n\n## Phase 1: Plan\n\n#### 1.0 Init\nHello\n",
    });
    expect(brokenWf?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(brokenWf?.hookSpecificOutput.permissionDecisionReason).toContain("W03");
    expect(brokenWf?.hookSpecificOutput.permissionDecisionReason).toContain("W04");

    // 5e. Valid workflow content -> allow (noop)
    const validContent = buildValidWorkflow({ tag: "GOOD" });
    expect(
      runClaude({
        file_path: path.join(tmpDir, ".trellis", "workflows", "good.md"),
        content: validContent,
      }),
    ).toBeNull();
    expect(
      runAgy({
        Path: path.join(tmpDir, ".trellis", "workflows", "good.md"),
        Content: validContent,
      }),
    ).toEqual({ decision: "ask" });

    // Write valid workflow to disk to test config.yaml & .developer guards
    const wfDir = path.join(tmpDir, ".trellis", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, "good.md"), validContent);
    fs.writeFileSync(path.join(wfDir, "bad.md"), "# broken\n");

    // 5f. config.yaml: unrelated edit -> noop; invalid/missing/broken default_workflow -> deny; valid -> ask
    const cfgPath = path.join(tmpDir, ".trellis", "config.yaml");
    const origCfg = fs.readFileSync(cfgPath, "utf-8");
    expect(
      runClaude(
        {
          file_path: cfgPath,
          old_string: "max_journal_lines: 2000",
          new_string: "max_journal_lines: 3000",
        },
        "Edit",
      ),
    ).toBeNull();

    const denyMissing = runClaude({
      file_path: cfgPath,
      content: `${origCfg}\ndefault_workflow: nonexistent\n`,
    });
    expect(denyMissing?.hookSpecificOutput.permissionDecision).toBe("deny");

    const denyBroken = runClaude({
      file_path: cfgPath,
      content: `${origCfg}\ndefault_workflow: bad\n`,
    });
    expect(denyBroken?.hookSpecificOutput.permissionDecision).toBe("deny");

    const denyHashWithoutSpace = runClaude({
      file_path: cfgPath,
      content: `${origCfg}\ndefault_workflow: good#id\n`,
    });
    expect(denyHashWithoutSpace?.hookSpecificOutput.permissionDecision).toBe(
      "deny",
    );

    const askValid = runClaude({
      file_path: cfgPath,
      content: `${origCfg}\ndefault_workflow: good # team default\n`,
    });
    expect(askValid?.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(askValid?.hookSpecificOutput.permissionDecisionReason).toContain(
      "good",
    );

    // 5g. .developer: invalid workflow= -> deny; valid workflow= -> ask
    const devPath = path.join(tmpDir, ".trellis", ".developer");
    const devDeny = runAgy(
      {
        Path: devPath,
        Content: "name=tester\nworkflow=bad\n",
      },
      "write_file",
    );
    expect(devDeny.decision).toBe("deny");

    const devAsk = runAgy(
      {
        Path: devPath,
        Content: "name=tester\nworkflow=good\n",
      },
      "write_file",
    );
    expect(devAsk.decision).toBe("force_ask");
    expect(devAsk.reason).toContain("good");

    // 5h. P0-3 security bypass regressions:
    //   - P0-3a: symlink inside .trellis/workflows/ pointing outside library -> deny
    const outsideFile = path.join(tmpDir, "outside-target.md");
    fs.writeFileSync(outsideFile, "# outside\n");
    const symlinkWf = path.join(wfDir, "linked.md");
    fs.symlinkSync(outsideFile, symlinkWf);
    const symlinkDeny = runClaude({
      file_path: symlinkWf,
      content: "# broken content via symlink\n",
    });
    expect(symlinkDeny?.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(symlinkDeny?.hookSpecificOutput.permissionDecisionReason).toContain(
      "symlink",
    );

    //   - P0-3b: relative write when cwd is inside .trellis/workflows -> deny
    const cwdBypassOut = execFileSync(PYTHON_CMD, [claudeGuard], {
      cwd: wfDir,
      env: cleanEnv(),
      input: JSON.stringify({
        session_id: "claude-guard",
        cwd: wfDir,
        hook_event_name: "PreToolUse",
        tool_name: "Write",
        tool_input: {
          file_path: "broken-rel.md",
          content: "# broken relative write\n",
        },
      }),
      encoding: "utf-8",
    }).trim();
    const cwdBypass = JSON.parse(cwdBypassOut) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(cwdBypass.hookSpecificOutput.permissionDecision).toBe("deny");

    //   - P0-3c: duplicate default_workflow key in config.yaml -> last key wins -> deny
    fs.writeFileSync(cfgPath, `${origCfg}\ndefault_workflow: good\n`);
    const dupKeyDeny = runClaude(
      {
        file_path: cfgPath,
        old_string: "default_workflow: good",
        new_string: "default_workflow: good\ndefault_workflow: bad..id",
      },
      "Edit",
    );
    expect(dupKeyDeny?.hookSpecificOutput.permissionDecision).toBe("deny");

    // 5i. TRELLIS_HOOKS=0 bypasses cleanly (Antigravity emits decision=ask for guard, {} for session/state hooks)
    const disabledOut = execFileSync(PYTHON_CMD, [agyGuard], {
      cwd: path.join(tmpDir, ".agents"),
      env: { ...cleanEnv(), TRELLIS_HOOKS: "0" },
      input: "{}",
      encoding: "utf-8",
    });
    expect(JSON.parse(disabledOut)).toEqual({ decision: "ask" });

    // P3-17: TRELLIS_HOOKS=0 on Antigravity session-start.py and inject-workflow-state.py emits "{}"
    const agyWsHook = path.join(tmpDir, ".agents", "hooks", "inject-workflow-state.py");
    const agySsHook = path.join(tmpDir, ".agents", "hooks", "session-start.py");
    expect(
      JSON.parse(
        execFileSync(PYTHON_CMD, [agyWsHook], {
          cwd: path.join(tmpDir, ".agents"),
          env: { ...cleanEnv(), TRELLIS_HOOKS: "0" },
          input: "{}",
          encoding: "utf-8",
        }),
      ),
    ).toEqual({});
    expect(
      JSON.parse(
        execFileSync(PYTHON_CMD, [agySsHook], {
          cwd: path.join(tmpDir, ".agents"),
          env: { ...cleanEnv(), TRELLIS_HOOKS: "0" },
          input: "{}",
          encoding: "utf-8",
        }),
      ),
    ).toEqual({});

    // P2-10: agy-preinvocation-*.json prunes expired (>7d) markers on write
    const runtimeDir = path.join(tmpDir, ".trellis", ".runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const expiredMarker = path.join(runtimeDir, "agy-preinvocation-expired001.json");
    fs.writeFileSync(expiredMarker, "{}");
    const tenDaysAgo = (Date.now() - 10 * 24 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(expiredMarker, tenDaysAgo, tenDaysAgo);
    execFileSync(PYTHON_CMD, [agyWsHook], {
      cwd: path.join(tmpDir, ".agents"),
      env: cleanEnv(),
      input: JSON.stringify({
        conversationId: "fresh-prune-conv",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "PreInvocation",
      }),
      encoding: "utf-8",
    });
    expect(fs.existsSync(expiredMarker)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // 6. `.agents/skills/` Codex + Antigravity platform collision fix
  // -------------------------------------------------------------------------
  it("omits hardcoded `--platform codex` from shared `.agents/skills/trellis-{start,continue}/SKILL.md`", () => {
    const codexFiles = collectCodexTemplates();
    const startSkill = codexFiles.get(".agents/skills/trellis-start/SKILL.md");
    const continueSkill = codexFiles.get(
      ".agents/skills/trellis-continue/SKILL.md",
    );
    expect(startSkill).toBeDefined();
    expect(continueSkill).toBeDefined();
    expect(startSkill).toContain("get_context.py --mode continuation");
    expect(continueSkill).toContain("get_context.py --mode continuation");
    expect(startSkill).not.toContain("--platform codex");
    expect(continueSkill).not.toContain("--platform codex");
  });

  // -------------------------------------------------------------------------
  // 7a. OpenCode & Pi `task_error` parity
  // -------------------------------------------------------------------------
  it("OpenCode inject-workflow-state.js emits task_error on missing/malformed/status-less task.json", async () => {
    copyTrellisFixture(tmpDir);
    const opencodeDir = path.join(tmpDir, ".opencode");
    fs.cpSync(path.join(TEMPLATES_ROOT, "opencode"), opencodeDir, {
      recursive: true,
    });
    const pluginUrl = pathToFileURL(
      path.join(opencodeDir, "plugins", "inject-workflow-state.js"),
    ).href;
    const { default: createPlugin } = (await import(pluginUrl)) as {
      default: (arg: { directory: string }) => Promise<
        Record<
          string,
          (
            input: unknown,
            output: { messages: unknown[] },
          ) => Promise<void>
        >
      >;
    };
    const plugin = await createPlugin({ directory: tmpDir });
    const transform = plugin["experimental.chat.messages.transform"];
    expect(transform).toBeDefined();

    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-25-corrupt");
    fs.mkdirSync(taskDir, { recursive: true });
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "opencode_oc-1.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-corrupt" }),
    );

    const runTransform = async () => {
      const output = {
        messages: [
          {
            info: { role: "user", sessionID: "oc-1" },
            parts: [{ type: "text", text: "continue" }],
          },
        ],
      };
      await transform?.({}, output);
      return (output.messages[0] as { parts: { text?: string }[] }).parts
        .map((p) => p.text ?? "")
        .join("\n");
    };

    // Missing task.json -> task_error
    expect(await runTransform()).toContain("Task: 12-25-corrupt (task_error)");

    // Malformed JSON -> task_error
    fs.writeFileSync(path.join(taskDir, "task.json"), "{bad-json");
    expect(await runTransform()).toContain("Task: 12-25-corrupt (task_error)");

    // Missing status -> task_error
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "12-25-corrupt" }),
    );
    expect(await runTransform()).toContain("Task: 12-25-corrupt (task_error)");
  });

  it("Pi extension emits task_error on malformed or status-less task.json", () => {
    copyTrellisFixture(tmpDir);
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-25-pi-bad");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(path.join(taskDir, "task.json"), "{corrupt");
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "pi_s1.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-pi-bad" }),
    );

    const src = getPiExtensionTemplate();
    const compiled = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const piStub = {
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(event, fn);
      },
      registerTool: () => undefined,
      registerCommand: () => undefined,
      sendMessage: () => undefined,
    };
    const mod = { exports: {} as { default?: (pi: unknown) => void } };
    const loader = new Function("require", "module", "exports", compiled);
    loader(
      (id: string) => {
        if (id.startsWith("@mariozechner/") || id.startsWith("@sinclair/")) {
          return { Type: { Object: () => ({}), String: () => ({}), Optional: (x: unknown) => x, Array: () => ({}), Union: () => ({}), Literal: () => ({}) } };
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require(id);
      },
      mod,
      mod.exports,
    );
    mod.exports.default?.(piStub);

    const beforeAgentStart = handlers.get("before_agent_start");
    expect(beforeAgentStart).toBeDefined();
    const res = beforeAgentStart?.(
      { prompt: "hello", systemPrompt: "" },
      {
        cwd: tmpDir,
        sessionManager: { getSessionId: () => "s1" },
      },
    ) as { message?: { content?: string } };
    expect(res?.message?.content).toContain("Task: 12-25-pi-bad (task_error)");
    expect(res?.message?.content).not.toContain("Status: no_task");
  });

  // -------------------------------------------------------------------------
  // 7b. OMP multi-workflow 4-level resolution
  // -------------------------------------------------------------------------
  it("OMP extension resolves workflows in 4-level precedence (task > .developer > config.yaml > workflow.md)", async () => {
    copyTrellisFixture(tmpDir);
    const wfDir = path.join(tmpDir, ".trellis", "workflows");
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      "[workflow-state:in_progress]\nGLOBAL_OMP\n[/workflow-state:in_progress]\n",
    );
    fs.writeFileSync(
      path.join(wfDir, "team-wf.md"),
      "[workflow-state:in_progress]\nTEAM_OMP\n[/workflow-state:in_progress]\n",
    );
    fs.writeFileSync(
      path.join(wfDir, "dev-wf.md"),
      "[workflow-state:in_progress]\nDEV_OMP\n[/workflow-state:in_progress]\n",
    );
    fs.writeFileSync(
      path.join(wfDir, "task-wf.md"),
      "[workflow-state:in_progress]\nTASK_OMP\n[/workflow-state:in_progress]\n",
    );

    const taskDir = path.join(tmpDir, ".trellis", "tasks", "12-25-omp");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "12-25-omp", title: "OMP", status: "in_progress" }),
    );
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "omp_s1.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-25-omp" }),
    );

    const invokeOmp = async () => {
      const src = getOmpExtensionTemplate();
      const compiled = ts.transpileModule(src, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const apiStub = {
        on: (event: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(event, fn);
        },
        registerTool: () => undefined,
        registerCommand: () => undefined,
        sendMessage: () => undefined,
        pi: {},
        typebox: { Type: { Object: () => ({}), String: () => ({}), Optional: (x: unknown) => x } },
      };
      const mod = { exports: {} as { default?: (api: unknown) => void } };
      const loader = new Function("require", "module", "exports", compiled);
      loader(
        (id: string) => {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          return require(id);
        },
        mod,
        mod.exports,
      );
      mod.exports.default?.(apiStub);
      const beforeAgentStart = handlers.get("before_agent_start");
      const res = (await beforeAgentStart?.(
        { prompt: "work", systemPrompt: "" },
        { cwd: tmpDir, sessionManager: { getSessionId: () => "s1" } },
      )) as { message?: { content?: string } } | undefined;
      return res?.message?.content ?? "";
    };

    // 4. Global fallback
    expect(await invokeOmp()).toContain("GLOBAL_OMP");

    // 3. Team default in config.yaml
    fs.appendFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "\ndefault_workflow: team-wf\n",
    );
    expect(await invokeOmp()).toContain("TEAM_OMP");

    // 2. Personal .developer override
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\nworkflow=dev-wf\n",
    );
    expect(await invokeOmp()).toContain("DEV_OMP");

    // 1. Per-task pin
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({
        id: "12-25-omp",
        title: "OMP",
        status: "in_progress",
        workflow: "task-wf",
      }),
    );
    expect(await invokeOmp()).toContain("TASK_OMP");

    // P1-7: OMP emits task_error on missing / malformed / null / empty-status task.json
    const taskErrorWf = "[workflow-state:task_error]\nOMP_TASK_ERROR_BODY\n[/workflow-state:task_error]\n";
    fs.writeFileSync(path.join(wfDir, "dev-wf.md"), taskErrorWf);
    fs.writeFileSync(path.join(wfDir, "task-wf.md"), taskErrorWf);
    fs.writeFileSync(path.join(tmpDir, ".trellis", "workflow.md"), taskErrorWf);
    fs.writeFileSync(path.join(taskDir, "task.json"), "{corrupt");
    expect(await invokeOmp()).toContain("OMP_TASK_ERROR_BODY");
    fs.writeFileSync(path.join(taskDir, "task.json"), "null");
    expect(await invokeOmp()).toContain("OMP_TASK_ERROR_BODY");
    fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ id: "12-25-omp", status: "  " }));
    expect(await invokeOmp()).toContain("OMP_TASK_ERROR_BODY");
    fs.rmSync(path.join(taskDir, "task.json"));
    expect(await invokeOmp()).toContain("OMP_TASK_ERROR_BODY");
  });

  // -------------------------------------------------------------------------
  // 7c. Snow multi-workflow 4-level resolution
  // -------------------------------------------------------------------------
  it("Snow write-trellis-context.py resolves workflows in 4-level precedence", () => {
    copyTrellisFixture(tmpDir);
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "demo-snow");
    fs.mkdirSync(path.join(tmpDir, ".trellis", "workflows"), { recursive: true });
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "scripts", "task.py"),
      [
        "#!/usr/bin/env python3",
        "import sys",
        'if "current" in sys.argv:',
        '    print("Current task: .trellis/tasks/demo-snow")',
        '    print("Source: session")',
        "    raise SystemExit(0)",
        "raise SystemExit(1)",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(taskDir, "prd.md"), "# Snow PRD\n");
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflow.md"),
      "SNOW_GLOBAL_WF\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "team-snow.md"),
      "SNOW_TEAM_WF\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "dev-snow.md"),
      "SNOW_DEV_WF\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "task-snow.md"),
      "SNOW_TASK_WF\n",
    );

    const snowHook = path.join(
      TEMPLATES_ROOT,
      "snow",
      "hooks",
      "write-trellis-context.py",
    );

    const runSnow = () => {
      const res = spawnSync(PYTHON_CMD, ["-X", "utf8", snowHook, "session"], {
        cwd: tmpDir,
        env: { ...cleanEnv(), SNOW_CWD: tmpDir, SNOW_SESSION_ID: "snow-1" },
        input: JSON.stringify({ sessionId: "snow-1", cwd: tmpDir }),
        encoding: "utf-8",
      });
      expect(res.status).toBe(0);
      const lastLine = (res.stdout ?? "").trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "{}";
      return (JSON.parse(lastLine) as { additionalContext?: string })
        .additionalContext ?? "";
    };

    // 4. Global fallback
    expect(runSnow()).toContain("SNOW_GLOBAL_WF");

    // 3. Team default
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: team-snow\n",
    );
    expect(runSnow()).toContain("SNOW_TEAM_WF");

    // 2. Personal .developer
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\nworkflow=dev-snow\n",
    );
    expect(runSnow()).toContain("SNOW_DEV_WF");

    // 1. Per-task pin
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "demo-snow", status: "in_progress", workflow: "task-snow" }),
    );
    const out = runSnow();
    expect(out).toContain("SNOW_TASK_WF");
    expect(out).toContain(".trellis/workflows/task-snow.md excerpt");
  });

  // -------------------------------------------------------------------------
  // 16. Shared-hooks fast-path & linear workflow-state parser parity
  // -------------------------------------------------------------------------
  it("extracts [workflow-state:*] blocks linearly with exact regex parity and O(N) unclosed-tag handling", () => {
    const wfHook = path.join(
      TEMPLATES_ROOT,
      "shared-hooks",
      "inject-workflow-state.py",
    );
    const pyOut = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, json, re, time",
          `spec = importlib.util.spec_from_file_location('wf_state', ${JSON.stringify(wfHook)})`,
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "legacy_re = re.compile(r'\\[workflow-state:([A-Za-z0-9_-]+)\\]\\s*\\n(.*?)\\n\\s*\\[/workflow-state:\\1\\]', re.DOTALL)",
          "def legacy(text):",
          "    out = {}",
          "    for m in legacy_re.finditer(text):",
          "        body = m.group(2).strip()",
          "        if body:",
          "            out[m.group(1)] = body",
          "    return out",
          "cases = [",
          "    '',",
          "    '[workflow-state:planning]\\nhello\\n[/workflow-state:planning]',",
          "    '[workflow-state:in-review]   \\nline1\\n\\nline2\\n   [/workflow-state:in-review]',",
          "    '[workflow-state:a]\\n[/workflow-state:a]\\nhello\\n[/workflow-state:a]',",
          "    '[workflow-state:a]\\nhello[/workflow-state:a]\\n[/workflow-state:a]',",
          "    '[workflow-state:bad!id]\\nhello\\n[/workflow-state:bad!id]',",
          "    '[workflow-state:foo\\n[workflow-state:bar]\\nok\\n[/workflow-state:bar]',",
          "    '[workflow-state:a]\\n[workflow-state:b]\\ninner\\n[/workflow-state:b]\\n[/workflow-state:a]',",
          "    '[workflow-state:dup]\\nfirst\\n[/workflow-state:dup]\\n[workflow-state:dup]\\n   \\n[/workflow-state:dup]',",
          "    '[workflow-state:a] inline\\n[/workflow-state:a]',",
          "    '[workflow-state:a]\\n\\n[/workflow-state:a]',",
          "    '[workflow-state:]\\nempty\\n[/workflow-state:]',",
          "]",
          "mismatches = [i for i, c in enumerate(cases) if mod._extract_workflow_state_blocks(c) != legacy(c)]",
          "t0 = time.perf_counter()",
          "adv = mod._extract_workflow_state_blocks('[workflow-state:unclosed]\\nline\\n' * 5000)",
          "adv_ms = (time.perf_counter() - t0) * 1000",
          "print(json.dumps({'mismatches': mismatches, 'advEmpty': adv == {}, 'advFast': adv_ms < 200}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(pyOut.trim())).toEqual({
      mismatches: [],
      advEmpty: true,
      advFast: true,
    });
  });

  it("inject-subagent-context fast-exits even when cwd contains `trellis-` and skips cold subprocess import", () => {
    const subagentHook = path.join(
      TEMPLATES_ROOT,
      "shared-hooks",
      "inject-subagent-context.py",
    );
    const trellisPrefixedDir = path.join(tmpDir, "trellis-worktree-demo");
    fs.mkdirSync(trellisPrefixedDir, { recursive: true });

    const noopOut = execFileSync(PYTHON_CMD, [subagentHook], {
      cwd: trellisPrefixedDir,
      env: cleanEnv(),
      input: JSON.stringify({
        cwd: trellisPrefixedDir,
        tool_name: "Read",
        tool_input: { file_path: "src/index.ts" },
      }),
      encoding: "utf-8",
    });
    expect(noopOut).toBe("");

    const importCheck = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, json, sys",
          `spec = importlib.util.spec_from_file_location('sub_mod', ${JSON.stringify(subagentHook)})`,
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "print(json.dumps({'subprocess': 'subprocess' in sys.modules, 'shlex': 'shlex' in sys.modules}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(importCheck.trim())).toEqual({
      subprocess: false,
      shlex: false,
    });
  });

  it("session-start reuses common.git.main_worktree_root on linked worktrees and uses --no-optional-locks to avoid index write locks", () => {
    copyTrellisFixture(tmpDir);
    const wtDir = path.join(tmpDir, "linked-wt");
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: tmpDir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# demo\n", "utf-8");
    execFileSync("git", ["add", "."], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "wt-demo", wtDir], {
      cwd: tmpDir,
      stdio: "ignore",
    });

    const ssHook = path.join(TEMPLATES_ROOT, "shared-hooks", "session-start.py");
    const pyOut = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, json",
          "from pathlib import Path",
          `spec = importlib.util.spec_from_file_location('ss_mod', ${JSON.stringify(ssHook)})`,
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "captured = []",
          "orig_run_git = mod._run_git",
          "def spy_git(root, args):",
          "    captured.append(args)",
          "    return orig_run_git(root, args)",
          "mod._run_git = spy_git",
          "fallback_called = [False]",
          "def spy_probe(cur):",
          "    fallback_called[0] = True",
          "    return None",
          "mod._rt.probe_linked_main_worktree = spy_probe",
          `wt = Path(${JSON.stringify(wtDir)}).resolve()`,
          `main = Path(${JSON.stringify(tmpDir)}).resolve()`,
          "git_line = mod._format_git_state(wt)",
          "matched = mod._find_worktree_matching_task(main / '.trellis', wt)",
          "print(json.dumps({'gitLine': git_line, 'args': captured, 'fallbackCalled': fallback_called[0], 'matched': matched}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(pyOut.trim())).toEqual({
      gitLine: "Git: branch wt-demo; clean.",
      args: [["--no-optional-locks", "status", "--porcelain=v1", "-b"]],
      fallbackCalled: false,
      matched: null,
    });
  });

  it("extracts workflow-state blocks in linear time with repeated unclosed opens and inline close tokens", () => {
    const hookPath = path.join(TEMPLATES_ROOT, "shared-hooks", "inject-workflow-state.py");
    const pyOut = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, json, time",
          `spec = importlib.util.spec_from_file_location('iws_mod', ${JSON.stringify(hookPath)})`,
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "doc = ('[workflow-state:a]\\nbody\\n' * 500) + 'prose [/workflow-state:a]\\n'",
          "t0 = time.perf_counter()",
          "res = mod._extract_workflow_state_blocks(doc)",
          "ms = (time.perf_counter() - t0) * 1000.0",
          "print(json.dumps({'blocks': res, 'ms': round(ms, 3)}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    const parsed = JSON.parse(pyOut.trim()) as { blocks: Record<string, string>; ms: number };
    expect(parsed.blocks).toEqual({});
    expect(parsed.ms).toBeLessThan(50);
  });
});
