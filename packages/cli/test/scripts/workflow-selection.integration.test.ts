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
const CODEX_HOOKS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/codex/hooks",
);
const COPILOT_HOOKS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/copilot/hooks",
);

const PYTHON = process.platform === "win32" ? "python" : "python3";

function makeWorkflow(
  tag: string,
  options: { continuationBlock?: string | null } = {},
): string {
  const continuation =
    options.continuationBlock === undefined
      ? [
          "[trellis-continuation]",
          `CONT_RULE_${tag}: route implementation -> 2.2a -> 2.2`,
          "[Cursor]",
          `CURSOR_ONLY_${tag}`,
          "[/Cursor]",
          "[Claude Code]",
          `CLAUDE_ONLY_${tag}`,
          "[/Claude Code]",
          "[/trellis-continuation]",
        ].join("\n")
      : options.continuationBlock;

  return [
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
    `- 1.0 Brainstorm (${tag})`,
    "",
    "[workflow-state:planning]",
    `PLANNING_${tag}`,
    "[/workflow-state:planning]",
    "",
    "[workflow-state:planning-inline]",
    `PLANNING_INLINE_${tag}`,
    "[/workflow-state:planning-inline]",
    "",
    "### Phase 2: Execute",
    `- 2.1 Implement (${tag})`,
    `- 2.2a Expert code review (${tag})`,
    "",
    "[workflow-state:in_progress]",
    `IN_PROGRESS_${tag}`,
    "[/workflow-state:in_progress]",
    "",
    "[workflow-state:in_progress-inline]",
    `IN_PROGRESS_INLINE_${tag}`,
    "[/workflow-state:in_progress-inline]",
    "",
    ...(continuation === null ? [] : [continuation, ""]),
    "## Phase 1: Plan",
    "",
    "#### 1.0 Brainstorm",
    `Plan body for ${tag}`,
    "",
    "---",
    "",
    "## Phase 2: Execute",
    "",
    "#### 2.1 Implement",
    `Implement body for ${tag}`,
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
  for (const file of [
    "session-start.py",
    "inject-workflow-state.py",
    "inject-shell-session-context.py",
  ]) {
    fs.copyFileSync(
      path.join(SHARED_HOOKS_DIR, file),
      path.join(hooksDir, file),
    );
  }
  const cursorHooksDir = path.join(root, ".cursor", "hooks");
  fs.mkdirSync(cursorHooksDir, { recursive: true });
  for (const file of ["session-start.py", "inject-shell-session-context.py"]) {
    fs.copyFileSync(
      path.join(SHARED_HOOKS_DIR, file),
      path.join(cursorHooksDir, file),
    );
  }
  const codexHooksDir = path.join(root, ".codex", "hooks");
  fs.mkdirSync(codexHooksDir, { recursive: true });
  fs.copyFileSync(
    path.join(CODEX_HOOKS_DIR, "session-start.py"),
    path.join(codexHooksDir, "session-start.py"),
  );
  const copilotHooksDir = path.join(root, ".github", "hooks");
  fs.mkdirSync(copilotHooksDir, { recursive: true });
  fs.copyFileSync(
    path.join(COPILOT_HOOKS_DIR, "session-start.py"),
    path.join(copilotHooksDir, "session-start.py"),
  );
}

function runPy(
  cwd: string,
  scriptRel: string,
  args: string[] = [],
  opts: {
    input?: string;
    env?: Record<string, string | undefined>;
    clearContextId?: boolean;
  } = {},
) {
  let env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(opts.clearContextId ? {} : { TRELLIS_CONTEXT_ID: "test_session_wf" }),
    ...opts.env,
  };
  if (opts.clearContextId) {
    const strippedKeys = new Set([
      "TRELLIS_CONTEXT_ID",
      "CURSOR_CONVERSATION_ID",
      "CURSOR_CONVERSATIONID",
      "CURSOR_TRANSCRIPT_PATH",
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "DSH_SESSION_ID",
      "SNOW_SESSION_ID",
      "GEMINI_SESSION_ID",
      "QODER_SESSION_ID",
      "KIRO_SESSION_ID",
      "COPILOT_SESSION_ID",
      "COPILOT_SESSIONID",
    ]);
    env = Object.fromEntries(
      Object.entries(env).filter(([k]) => !strippedKeys.has(k)),
    );
  }
  return spawnSync(PYTHON, [path.join(cwd, scriptRel), ...args], {
    cwd,
    input: opts.input,
    encoding: "utf-8",
    env,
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

  it("extracts [trellis-continuation] across workflow precedence and supports --platform filtering", () => {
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

    let res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "continuation",
      "--platform",
      "cursor",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONT_RULE_GLOBAL");
    expect(res.stdout).toContain("CURSOR_ONLY_GLOBAL");
    expect(res.stdout).not.toContain("CLAUDE_ONLY_GLOBAL");

    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: team-flow\n",
      "utf-8",
    );
    res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "continuation",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONT_RULE_TEAM");

    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=tester\nworkflow=personal-flow\n",
      "utf-8",
    );
    res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "continuation",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONT_RULE_PERSONAL");

    const createRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "create",
      "Pin Cont",
      "--description",
      "Verify continuation pin",
      "--slug",
      "pin-cont",
      "--workflow",
      "task-flow",
    ]);
    expect(createRes.status).toBe(0);

    res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "continuation",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("CONT_RULE_TASK");
  });

  it.each([
    ["missing block", null, "missing [trellis-continuation] block"],
    [
      "duplicate blocks",
      "[trellis-continuation]\nA\n[/trellis-continuation]\n\n[trellis-continuation]\nB\n[/trellis-continuation]",
      "duplicate [trellis-continuation] blocks",
    ],
    [
      "empty/whitespace body",
      "[trellis-continuation]\n   \n\t\n[/trellis-continuation]",
      "empty [trellis-continuation] block",
    ],
    [
      "unclosed block",
      "[trellis-continuation]\nNo close here",
      "unclosed [trellis-continuation] block",
    ],
    [
      "orphan closing tag",
      "[/trellis-continuation]",
      "unexpected closing [/trellis-continuation] tag",
    ],
    [
      "nested block",
      "[trellis-continuation]\nouter\n[trellis-continuation]\ninner\n[/trellis-continuation]\n[/trellis-continuation]",
      "nested [trellis-continuation] block",
    ],
    [
      "malformed marker",
      "[trellis-continuation:bad]\nbody\n[/trellis-continuation:bad]",
      "mismatched continuation marker",
    ],
  ] as const)(
    "fails closed with invalid_continuation_contract on %s without falling back to global",
    (_label, badBlock, expectedReason) => {
      // Global .trellis/workflow.md has a valid [trellis-continuation] block,
      // while the selected custom variant is broken — must fail closed.
      fs.writeFileSync(
        path.join(tmpDir, ".trellis", "workflows", "broken.md"),
        makeWorkflow("BROKEN", { continuationBlock: badBlock }),
        "utf-8",
      );
      fs.writeFileSync(
        path.join(tmpDir, ".trellis", "config.yaml"),
        "default_workflow: broken\n",
        "utf-8",
      );

      const res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
        "--mode",
        "continuation",
      ]);
      expect(res.status).toBe(2);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("invalid_continuation_contract");
      expect(res.stderr).toContain(".trellis/workflows/broken.md");
      expect(res.stderr).toContain(expectedReason);
      expect(res.stderr).not.toContain("CONT_RULE_GLOBAL");
    },
  );

  it("strips [trellis-continuation] from --mode phase and SessionStart hooks and emits dynamic Full guide", () => {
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

    const phaseRes = runPy(tmpDir, ".trellis/scripts/get_context.py", [
      "--mode",
      "phase",
    ]);
    expect(phaseRes.status).toBe(0);
    expect(phaseRes.stdout).toContain("2.2a Expert code review (REVIEW_FIRST)");
    expect(phaseRes.stdout).not.toContain("[trellis-continuation]");
    expect(phaseRes.stdout).not.toContain("CONT_RULE_REVIEW_FIRST");

    const hooks: [string, string][] = [
      [
        ".cursor/hooks/session-start.py",
        JSON.stringify({ cwd: tmpDir, conversation_id: "conv-ss" }),
      ],
      [
        ".codex/hooks/session-start.py",
        JSON.stringify({ cwd: tmpDir, session_id: "sess-codex" }),
      ],
      [
        ".github/hooks/session-start.py",
        JSON.stringify({ cwd: tmpDir, session_id: "sess-copilot" }),
      ],
    ];

    for (const [hookRel, payload] of hooks) {
      const res = runPy(tmpDir, hookRel, [], { input: payload });
      expect(res.status, `${hookRel}: ${res.stderr}`).toBe(0);
      const parsed = JSON.parse(res.stdout) as {
        hookSpecificOutput: { additionalContext: string };
      };
      const ctx = parsed.hookSpecificOutput.additionalContext;
      expect(ctx, hookRel).toContain(
        "Full guide: .trellis/workflows/review-first.md.",
      );
      expect(ctx, hookRel).not.toContain("Full guide: .trellis/workflow.md.");
      expect(ctx, hookRel).not.toContain("[trellis-continuation]");
      expect(ctx, hookRel).not.toContain("CONT_RULE_REVIEW_FIRST");
    }
  });

  it("reports resolved workflow path in get_context.py text and JSON output", () => {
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

    const textRes = runPy(tmpDir, ".trellis/scripts/get_context.py");
    expect(textRes.status).toBe(0);
    expect(textRes.stdout).toContain(
      "Workflow: .trellis/workflows/review-first.md",
    );

    const jsonRes = runPy(tmpDir, ".trellis/scripts/get_context.py", ["--json"]);
    expect(jsonRes.status).toBe(0);
    const data = JSON.parse(jsonRes.stdout) as { workflow: string };
    expect(data.workflow).toBe(".trellis/workflows/review-first.md");
  });

  it("bridges session identity via shell tickets for get_context.py modes and degrades on concurrent ambiguity", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "pinned-flow.md"),
      makeWorkflow("PINNED_TICKET"),
      "utf-8",
    );

    // Create a task pinned to pinned-flow bound to cursor_conv-ticket-a
    const createRes = runPy(
      tmpDir,
      ".trellis/scripts/task.py",
      [
        "create",
        "Ticket Test",
        "--description",
        "Test shell ticket for get_context.py",
        "--slug",
        "ticket-test",
        "--workflow",
        "pinned-flow",
      ],
      { env: { TRELLIS_CONTEXT_ID: "cursor_conv-ticket-a" } },
    );
    expect(createRes.status).toBe(0);

    // Emit pre-shell ticket for chained get_context.py invocations (no TRELLIS_CONTEXT_ID in child!)
    const hookRes = runPy(
      tmpDir,
      ".cursor/hooks/inject-shell-session-context.py",
      [],
      {
        clearContextId: true,
        input: JSON.stringify({
          cwd: tmpDir,
          conversation_id: "conv-ticket-a",
          command:
            "python3 ./.trellis/scripts/get_context.py && python3 ./.trellis/scripts/get_context.py --mode continuation",
        }),
      },
    );
    expect(hookRes.status).toBe(0);

    // Default mode resolves active task + pinned workflow without TRELLIS_CONTEXT_ID
    const defaultRes = runPy(tmpDir, ".trellis/scripts/get_context.py", [], {
      clearContextId: true,
    });
    expect(defaultRes.status).toBe(0);
    expect(defaultRes.stdout).toContain("ticket-test");
    expect(defaultRes.stdout).toContain(
      "Workflow: .trellis/workflows/pinned-flow.md",
    );

    // --mode phase resolves pinned workflow via ticket
    const phaseRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "phase"],
      { clearContextId: true },
    );
    expect(phaseRes.status).toBe(0);
    expect(phaseRes.stdout).toContain("2.2a Expert code review (PINNED_TICKET)");

    // --mode continuation resolves pinned workflow via ticket
    const contRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation"],
      { clearContextId: true },
    );
    expect(contRes.status).toBe(0);
    expect(contRes.stdout).toContain("CONT_RULE_PINNED_TICKET");

    // Second concurrent window writes a competing ticket -> safely degrades (no cross-window leak)
    const competingHook = runPy(
      tmpDir,
      ".cursor/hooks/inject-shell-session-context.py",
      [],
      {
        clearContextId: true,
        input: JSON.stringify({
          cwd: tmpDir,
          conversation_id: "conv-ticket-b",
          command: "python3 ./.trellis/scripts/get_context.py --mode continuation",
        }),
      },
    );
    expect(competingHook.status).toBe(0);

    const degradedRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation"],
      { clearContextId: true },
    );
    expect(degradedRes.status).toBe(0);
    expect(degradedRes.stdout).toContain("CONT_RULE_GLOBAL");
    expect(degradedRes.stdout).not.toContain("CONT_RULE_PINNED_TICKET");

    // Clean tickets and verify shell punctuation (semicolon/pipe) still emits a matching ticket
    fs.rmSync(path.join(tmpDir, ".trellis", ".runtime", "shell-tickets"), {
      recursive: true,
      force: true,
    });
    const punctHook = runPy(
      tmpDir,
      ".cursor/hooks/inject-shell-session-context.py",
      [],
      {
        clearContextId: true,
        input: JSON.stringify({
          cwd: tmpDir,
          conversation_id: "conv-ticket-a",
          command: "python3 ./.trellis/scripts/get_context.py; echo done",
        }),
      },
    );
    expect(punctHook.status).toBe(0);
    const punctRes = runPy(
      tmpDir,
      ".trellis/scripts/get_context.py",
      ["--mode", "continuation"],
      { clearContextId: true },
    );
    expect(punctRes.status).toBe(0);
    expect(punctRes.stdout).toContain("CONT_RULE_PINNED_TICKET");
  });

  it("rejects non-invocation get_context.py arguments and shell operators as task_ref in shell-ticket hook", () => {
    const ticketDir = path.join(tmpDir, ".trellis", ".runtime", "shell-tickets");
    fs.rmSync(ticketDir, { recursive: true, force: true });

    for (const command of [
      "echo get_context.py && whoami",
      "rm -f ./.trellis/scripts/get_context.py",
      "python3 -c 'print(1)' get_context.py",
    ]) {
      const res = runPy(
        tmpDir,
        ".cursor/hooks/inject-shell-session-context.py",
        [],
        {
          clearContextId: true,
          input: JSON.stringify({
            cursor_version: "3.1.17",
            hook_event_name: "beforeShellExecution",
            cwd: tmpDir,
            conversation_id: "conv-non-invoke",
            command,
          }),
        },
      );
      expect(res.status).toBe(0);
      expect(res.stdout.trim()).toBe("");
    }
    expect(fs.existsSync(ticketDir)).toBe(false);

    // `task.py start && echo ok` must not record `&&` as `task_ref`.
    const opRes = runPy(
      tmpDir,
      ".cursor/hooks/inject-shell-session-context.py",
      [],
      {
        clearContextId: true,
        input: JSON.stringify({
          cwd: tmpDir,
          conversation_id: "conv-op-ref",
          command: "python3 ./.trellis/scripts/task.py start && echo ok",
        }),
      },
    );
    expect(opRes.status).toBe(0);
    const [ticketFile] = fs.readdirSync(ticketDir);
    const ticket = JSON.parse(
      fs.readFileSync(path.join(ticketDir, ticketFile), "utf-8"),
    ) as { subcommands: { name: string; task_ref?: string }[] };
    expect(ticket.subcommands).toEqual([{ name: "start" }]);
  });

  it("rejects hyphen-suffixed malformed continuation markers as mismatched", () => {
    const cases = [
      "## Phase Index\n\n[trellis-continuation-v2]\nbody\n[/trellis-continuation]\n",
      "## Phase Index\n\n[trellis-continuation]\nbody\n[/trellis-continuation-end]\n",
    ];
    for (const body of cases) {
      fs.writeFileSync(
        path.join(tmpDir, ".trellis", "workflow.md"),
        body,
        "utf-8",
      );
      const res = runPy(tmpDir, ".trellis/scripts/get_context.py", [
        "--mode",
        "continuation",
      ]);
      expect(res.status).toBe(2);
      expect(res.stderr).toContain("mismatched continuation marker");
    }
  });

  it("resolves workflow relative path accurately when invoked via a symlinked workspace root", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workflows", "review-first.md"),
      makeWorkflow("SYMLINK_FLOW"),
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "default_workflow: review-first\n",
      "utf-8",
    );

    const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wf-link-"));
    const linkedRoot = path.join(linkParent, "repo-link");
    try {
      fs.symlinkSync(tmpDir, linkedRoot, "dir");
      const jsonRes = runPy(linkedRoot, ".trellis/scripts/get_context.py", [
        "--json",
      ]);
      expect(jsonRes.status).toBe(0);
      const data = JSON.parse(jsonRes.stdout) as { workflow: string };
      expect(data.workflow).toBe(".trellis/workflows/review-first.md");
    } finally {
      fs.rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it("keeps [trellis-continuation] stripping parity across workflow_phase.py, Python session-start hooks, and OpenCode", () => {
    const sample =
      "## Phase Index\n\nKeep before.\n\n[trellis-continuation]\nRule 1\n[/trellis-continuation]\n\nKeep after.\n";
    const pyCheck = spawnSync(
      PYTHON,
      [
        "-c",
        `
import importlib.util, pathlib, sys
sample = ${JSON.stringify(sample)}
files = [
  "packages/cli/src/templates/shared-hooks/session-start.py",
  "packages/cli/src/templates/codex/hooks/session-start.py",
  "packages/cli/src/templates/copilot/hooks/session-start.py",
]
for f in files:
  spec = importlib.util.spec_from_file_location("mod", pathlib.Path(f))
  mod = importlib.util.module_from_spec(spec)
  spec.loader.exec_module(mod)
  out = mod._strip_breadcrumb_tag_blocks(sample)
  assert "[trellis-continuation]" not in out and "Rule 1" not in out, (f, out)
  assert "Keep before." in out and "Keep after." in out, (f, out)
`,
      ],
      { cwd: REPO_ROOT, encoding: "utf-8" },
    );
    expect(pyCheck.status).toBe(0);
    expect(pyCheck.stderr).toBe("");

    const opencodeSrc = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "packages/cli/src/templates/opencode/lib/session-utils.js",
      ),
      "utf-8",
    );
    expect(opencodeSrc).toContain(
      "\\[trellis-continuation\\]\\s*\\n(?:[\\s\\S]*?\\n)?\\s*\\[\\/trellis-continuation\\]",
    );
  });
});
