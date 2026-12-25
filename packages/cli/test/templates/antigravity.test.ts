import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectAntigravityTemplates } from "../../src/configurators/antigravity.js";
import { collectPiTemplates } from "../../src/configurators/pi.js";
import { configurePlatform } from "../../src/configurators/index.js";
import { scrubNamedHooksJson } from "../../src/utils/uninstall-scrubbers.js";

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";

describe("Antigravity 2.0 & CLI integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-agy-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("shares byte-identical .agents/skills/ entries with Pi", () => {
    const agyFiles = collectAntigravityTemplates();
    const piFiles = collectPiTemplates();

    const agySkills = [...agyFiles.entries()].filter(([k]) =>
      k.startsWith(".agents/skills/"),
    );
    expect(agySkills.length).toBeGreaterThan(0);

    for (const [filePath, content] of agySkills) {
      expect(piFiles.get(filePath)).toBe(content);
    }
  });

  it("scrubNamedHooksJson strips only Trellis hooks and preserves user hooks", () => {
    const hooksJson = JSON.stringify(
      {
        "trellis-session-start": {
          enabled: true,
          SessionStart: [
            { type: "command", command: "python3 ./hooks/session-start.py" },
          ],
        },
        "user-custom-lint": {
          enabled: true,
          PostToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: "./scripts/lint.sh" }],
            },
          ],
        },
      },
      null,
      2,
    );

    const res = scrubNamedHooksJson(hooksJson, [
      ".agents/hooks/session-start.py",
    ]);
    expect(res.fullyEmpty).toBe(false);
    const parsed = JSON.parse(res.content) as Record<string, unknown>;
    expect(parsed["trellis-session-start"]).toBeUndefined();
    expect(parsed["user-custom-lint"]).toBeDefined();
  });

  it("executes Antigravity hooks end-to-end with native payload and output schemas", async () => {
    await configurePlatform("antigravity", tmpDir);
    // Copy trellis scripts + workflow.md into the fixture workspace
    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(tmpDir, ".trellis"),
      { recursive: true },
    );

    const hooksDir = path.join(tmpDir, ".agents", "hooks");
    const convId = "agy-conv-12345";

    // 1. SessionStart emits injectSteps[0].systemMessage.systemMessage
    const ssOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "session-start.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "SessionStart",
        }),
        encoding: "utf-8",
      },
    );
    const ssJson = JSON.parse(ssOut) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(ssJson.injectSteps[0]?.systemMessage.systemMessage).toContain(
      "<session-context>",
    );

    // 2. PreInvocation deduplicates within the same turn and re-injects on a new turn
    // even if invocationNum increases monotonically across turns.
    const piOut1 = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-workflow-state.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreInvocation",
          invocationNum: 1,
          initialNumSteps: 10,
          lastUserInput: "Add new feature",
        }),
        encoding: "utf-8",
      },
    );
    const piJson1 = JSON.parse(piOut1) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(piJson1.injectSteps[0]?.systemMessage.systemMessage).toContain(
      "<workflow-state>",
    );

    const piOut2 = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-workflow-state.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreInvocation",
          invocationNum: 2,
          initialNumSteps: 10,
          lastUserInput: "Add new feature",
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(piOut2)).toEqual({});

    const piOut3 = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-workflow-state.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreInvocation",
          invocationNum: 3,
          initialNumSteps: 16,
          lastUserInput: "Now write tests",
        }),
        encoding: "utf-8",
      },
    );
    const piJson3 = JSON.parse(piOut3) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(piJson3.injectSteps[0]?.systemMessage.systemMessage).toContain(
      "<workflow-state>",
    );

    // 3. PreToolUse(run_command) writes shell ticket and emits decision=ask
    // (never `{}`, which agy 1.4.1+ / 2.0 denies fail-closed, and never `allow`,
    // which bypasses Desktop App command approval).
    const shellOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-1",
            name: "run_command",
            args: {
              CommandLine: "python3 ./.trellis/scripts/task.py start 11-25-demo",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(shellOut)).toEqual({ decision: "ask" });

    // Non-task.py run_command also emits decision=ask (never `{}`)
    const shellNoopOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-1b",
            name: "run_command",
            args: {
              CommandLine: "git status",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(shellNoopOut)).toEqual({ decision: "ask" });
    const ticketsDir = path.join(
      tmpDir,
      ".trellis",
      ".runtime",
      "shell-tickets",
    );
    const tickets = fs.readdirSync(ticketsDir).filter((f) => f.endsWith(".json"));
    expect(tickets.length).toBe(1);
    const firstTicket = tickets[0];
    expect(firstTicket).toBeDefined();
    const ticket = JSON.parse(
      fs.readFileSync(path.join(ticketsDir, firstTicket ?? ""), "utf-8"),
    ) as { context_key: string; platform: string };
    expect(ticket.platform).toBe("antigravity");
    expect(ticket.context_key).toContain("antigravity");

    // 4. PreToolUse(invoke_subagent) overwrites Prompt with injected task context
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "11-25-demo");
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "task.json"),
      JSON.stringify({ id: "11-25-demo", title: "Demo", status: "in_progress" }),
    );
    fs.writeFileSync(path.join(taskDir, "prd.md"), "# Demo PRD\nBuild demo.\n");
    fs.writeFileSync(
      path.join(taskDir, "implement.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "workflow" }) + "\n",
    );
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `${ticket.context_key}.json`),
      JSON.stringify({ current_task: ".trellis/tasks/11-25-demo" }),
    );

    const subOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-2",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Role: "Implementer",
              Prompt: "Implement demo",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    const subJson = JSON.parse(subOut) as {
      decision: string;
      overwrite: { Prompt: string };
    };
    expect(subJson.decision).toBe("allow");
    expect(subJson.overwrite.Prompt).toContain("<!-- trellis-hook-injected -->");
    expect(subJson.overwrite.Prompt).toContain("Build demo.");

    // 5. Non-Trellis built-in subagents return decision=ask (never `{}`)
    const builtinSubOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-3",
            name: "invoke_subagent",
            args: {
              TypeName: "research",
              Role: "Codebase Researcher",
              Prompt: "Search files",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(builtinSubOut)).toEqual({ decision: "ask" });

    // 6. PreToolUse(invoke_subagent) for trellis-research:
    //    (a) active task grants task-local research/ writes and uses Antigravity tool names
    const researchWithTaskOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-4",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-research",
              Role: "Researcher",
              Prompt: "Investigate hook contracts",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    const researchWithTaskJson = JSON.parse(researchWithTaskOut) as {
      decision: string;
      overwrite: { Prompt: string };
    };
    expect(researchWithTaskJson.decision).toBe("allow");
    expect(researchWithTaskJson.overwrite.Prompt).toContain(
      ".trellis/tasks/11-25-demo/research/*.md",
    );
    expect(researchWithTaskJson.overwrite.Prompt).toContain("`write_file`");
    expect(researchWithTaskJson.overwrite.Prompt).not.toContain("mcp__exa__");

    //    (b) unmatched conversationId does NOT borrow another window's active task
    const researchUnmatchedOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: "agy-conv-other-window",
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-5",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-research",
              Role: "Researcher",
              Prompt: "Investigate hook contracts",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    const researchUnmatchedJson = JSON.parse(researchUnmatchedOut) as {
      decision: string;
      overwrite: { Prompt: string };
    };
    expect(researchUnmatchedJson.decision).toBe("allow");
    expect(researchUnmatchedJson.overwrite.Prompt).toContain(
      "ask the user where to write output",
    );
    expect(researchUnmatchedJson.overwrite.Prompt).not.toContain(
      ".trellis/tasks/11-25-demo/research",
    );

    //    (c) non-task in-repo directory pointer (e.g. `src`) is rejected with decision=ask
    fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `${ticket.context_key}.json`),
      JSON.stringify({ current_task: "src" }),
    );
    const researchNonTaskDirOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-6",
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-research",
              Role: "Researcher",
              Prompt: "Investigate hook contracts",
            },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(researchNonTaskDirOut)).toEqual({ decision: "ask" });

    // 7. TRELLIS_HOOKS=0 early-exit still emits decision=ask on Antigravity PreToolUse
    const disabledShellOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        env: { ...process.env, TRELLIS_HOOKS: "0" },
        input: "{}",
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(disabledShellOut)).toEqual({ decision: "ask" });

    const disabledSubOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-subagent-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        env: { ...process.env, TRELLIS_HOOKS: "0" },
        input: "{}",
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(disabledSubOut)).toEqual({ decision: "ask" });
  });

  it("merges existing .agents/hooks.json on configurePlatform without clobbering user hooks or disabled flags", async () => {
    const hooksPath = path.join(tmpDir, ".agents", "hooks.json");
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          "user-custom-lint": {
            enabled: true,
            PostToolUse: [
              {
                matcher: "run_command",
                hooks: [{ type: "command", command: "./scripts/lint.sh" }],
              },
            ],
          },
          "trellis-workflow-state": {
            enabled: false,
            PreInvocation: [],
          },
        },
        null,
        2,
      ),
    );

    await configurePlatform("antigravity", tmpDir);

    const merged = JSON.parse(fs.readFileSync(hooksPath, "utf-8")) as Record<
      string,
      { enabled?: boolean }
    >;
    expect(merged["user-custom-lint"]).toBeDefined();
    expect(merged["trellis-workflow-state"]?.enabled).toBe(false);
    expect(merged["trellis-session-start"]?.enabled).toBe(true);
    expect(merged["trellis-subagent-context"]?.enabled).toBe(true);
  });

  it("bridges task.py create and start via shell tickets and re-injects PreInvocation on mid-turn state changes", async () => {
    await configurePlatform("antigravity", tmpDir);
    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(tmpDir, ".trellis"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis", ".developer"), "name=tester\n");

    const hooksDir = path.join(tmpDir, ".agents", "hooks");
    const taskScript = path.join(tmpDir, ".trellis", "scripts", "task.py");
    const convId = "81545cda-e358-49a2-9206-7e49a7cd7de2";
    const transcriptPath = path.join(tmpDir, "transcript.jsonl");
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "继续" }) + "\n",
    );

    // Strip ambient session env vars so task.py MUST resolve via shell tickets.
    const strippedEnvKeys = new Set([
      "TRELLIS_CONTEXT_ID",
      "CLAUDE_CODE_SESSION_ID",
      "CODEX_THREAD_ID",
      "CURSOR_CONVERSATION_ID",
      "CURSOR_CONVERSATIONID",
      "DSH_SESSION_ID",
      "SNOW_SESSION_ID",
    ]);
    const cleanEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !strippedEnvKeys.has(key)),
    );

    const runPreInvocation = (
      invocationNum: number,
      initialNumSteps: number,
      lastUserInput: string,
    ): { injectSteps?: { systemMessage: { systemMessage: string } }[] } => {
      const out = execFileSync(
        PYTHON_CMD,
        [path.join(hooksDir, "inject-workflow-state.py")],
        {
          cwd: path.join(tmpDir, ".agents"),
          env: cleanEnv,
          input: JSON.stringify({
            conversationId: convId,
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            transcriptPath,
            hookEventName: "PreInvocation",
            invocationNum,
            initialNumSteps,
            lastUserInput,
          }),
          encoding: "utf-8",
        },
      );
      return JSON.parse(out) as {
        injectSteps?: { systemMessage: { systemMessage: string } }[];
      };
    };

    // 1. Initial PreInvocation injects no_task; subsequent model steps in the
    // same turn deduplicate even when Antigravity increments initialNumSteps.
    const turn1Step1 = runPreInvocation(1, 2, "继续");
    expect(turn1Step1.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "Status: no_task",
    );
    expect(runPreInvocation(2, 9, "继续")).toEqual({});

    // 2. Non-invocation commands mentioning `task.py create` must NOT write tickets;
    // real `task.py create` writes a shell ticket and ignores whitespace-only alias keys.
    const ticketsDir = path.join(tmpDir, ".trellis", ".runtime", "shell-tickets");
    const echoOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv,
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-echo",
            name: "run_command",
            args: { CommandLine: "echo ./.trellis/scripts/task.py create demo" },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(echoOut)).toEqual({ decision: "ask" });
    expect(fs.existsSync(ticketsDir)).toBe(false);

    const createCmd = `python3 ./.trellis/scripts/task.py create "Demo task" --slug demo-create --description "Demo desc"`;
    const createHookOut = execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv,
        input: JSON.stringify({
          conversation_id: "   ",
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-create",
            name: "run_command",
            args: { CommandLine: createCmd },
          },
        }),
        encoding: "utf-8",
      },
    );
    expect(JSON.parse(createHookOut)).toEqual({ decision: "ask" });

    const createTickets = fs.readdirSync(ticketsDir).filter((f) => f.endsWith(".json"));
    expect(createTickets.length).toBe(1);
    const createTicket = JSON.parse(
      fs.readFileSync(path.join(ticketsDir, createTickets[0] ?? ""), "utf-8"),
    ) as { context_key: string; conversation_id: string | null };
    expect(createTicket.context_key).toBe(`antigravity_${convId}`);
    expect(createTicket.conversation_id).toBe(convId);

    // 3. Running `task.py create` without TRELLIS_CONTEXT_ID binds the session pointer
    // and seeds empty implement.jsonl / check.jsonl because Antigravity is sub-agent-capable.
    const createStdout = execFileSync(
      PYTHON_CMD,
      [taskScript, "create", "Demo task", "--slug", "demo-create", "--description", "Demo desc"],
      { cwd: tmpDir, env: cleanEnv, encoding: "utf-8" },
    );
    const createdTaskDir = createStdout.trim().split("\n").pop() ?? "";
    expect(createdTaskDir).toContain("demo-create");
    expect(fs.existsSync(path.join(tmpDir, createdTaskDir, "implement.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, createdTaskDir, "check.jsonl"))).toBe(true);

    const sessionFile = path.join(
      tmpDir,
      ".trellis",
      ".runtime",
      "sessions",
      `antigravity_${convId}.json`,
    );
    expect(fs.existsSync(sessionFile)).toBe(true);

    // 4. Mid-turn PreInvocation detects no_task -> planning and injects immediately,
    // then deduplicates on the next step with higher initialNumSteps.
    const turn1AfterCreate = runPreInvocation(3, 15, "继续");
    expect(turn1AfterCreate.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(planning)",
    );
    expect(runPreInvocation(4, 21, "继续")).toEqual({});

    // Curate manifests before starting the task (sub-agent readiness gate).
    fs.writeFileSync(
      path.join(tmpDir, createdTaskDir, "implement.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "workflow" }) + "\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, createdTaskDir, "check.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "workflow" }) + "\n",
    );

    // 5. `task.py start` via shell ticket flips planning -> in_progress;
    // mid-turn PreInvocation immediately injects in_progress without waiting for a new user turn.
    const startCmd = `python3 ./.trellis/scripts/task.py start ${createdTaskDir}`;
    execFileSync(
      PYTHON_CMD,
      [path.join(hooksDir, "inject-shell-session-context.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        env: cleanEnv,
        input: JSON.stringify({
          conversationId: convId,
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "tc-start",
            name: "run_command",
            args: { CommandLine: startCmd },
          },
        }),
        encoding: "utf-8",
      },
    );
    const startStdout = execFileSync(
      PYTHON_CMD,
      [taskScript, "start", createdTaskDir],
      { cwd: tmpDir, env: cleanEnv, encoding: "utf-8" },
    );
    expect(startStdout).toContain(`Source: session:antigravity_${convId}`);

    const turn1AfterStart = runPreInvocation(5, 28, "继续");
    expect(turn1AfterStart.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(in_progress)",
    );
    expect(runPreInvocation(6, 35, "继续")).toEqual({});

    // 6. A new user turn with IDENTICAL user text ("继续") advances USER_INPUT
    // step_index in transcriptPath and re-injects fresh workflow-state.
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 40, type: "USER_INPUT", content: "继续" }) + "\n",
    );
    const turn2Step1 = runPreInvocation(7, 41, "继续");
    expect(turn2Step1.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(in_progress)",
    );
    expect(runPreInvocation(8, 46, "继续")).toEqual({});

    // 7. Even when USER_INPUT entries omit step_index (or carry a bool) inside the
    // same <64KB chunk, exact byte offsets still distinguish consecutive turns.
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "继续" }) + "\n",
    );
    const turn3Step1 = runPreInvocation(9, 50, "继续");
    expect(turn3Step1.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(in_progress)",
    );
    expect(runPreInvocation(10, 54, "继续")).toEqual({});

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: true, type: "USER_INPUT", content: "继续" }) + "\n",
    );
    const turn4Step1 = runPreInvocation(11, 58, "继续");
    expect(turn4Step1.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(in_progress)",
    );
    expect(runPreInvocation(12, 62, "继续")).toEqual({});
  });

  it("treats Antigravity as a hook-backed sub-agent platform in phase extraction and SessionStart routing", async () => {
    await configurePlatform("antigravity", tmpDir);
    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(tmpDir, ".trellis"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis", ".developer"), "name=tester\n");

    const getContext = path.join(tmpDir, ".trellis", "scripts", "get_context.py");
    const step13 = execFileSync(
      PYTHON_CMD,
      [getContext, "--mode", "phase", "--step", "1.3", "--platform", "antigravity"],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    expect(step13).toContain("Curate `implement.jsonl` and `check.jsonl`");
    expect(step13).not.toContain("Skip this step. Context is loaded directly");

    const step21 = execFileSync(
      PYTHON_CMD,
      [getContext, "--mode", "phase", "--step", "2.1", "--platform", "antigravity"],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    expect(step21).toContain("Spawn the implement sub-agent");
    expect(step21).toContain("The platform hook/plugin auto-handles:");
    expect(step21).not.toContain("trellis-before-dev");

    const step22 = execFileSync(
      PYTHON_CMD,
      [getContext, "--mode", "phase", "--step", "2.2", "--platform", "antigravity"],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    expect(step22).toContain("Spawn the check sub-agent");

    const ssOut = execFileSync(
      PYTHON_CMD,
      [path.join(tmpDir, ".agents", "hooks", "session-start.py")],
      {
        cwd: path.join(tmpDir, ".agents"),
        input: JSON.stringify({
          conversationId: "agy-routing-filter",
          workspacePaths: [tmpDir],
          cwd: tmpDir,
          hookEventName: "SessionStart",
        }),
        encoding: "utf-8",
      },
    );
    const ssJson = JSON.parse(ssOut) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    const msg = ssJson.injectSteps[0]?.systemMessage.systemMessage ?? "";
    expect(msg).toContain("dispatch `trellis-implement` / `trellis-check`");
    expect(msg).not.toContain("Before editing -> `trellis-before-dev`");

    // Mismatched [workflow-state:A]...[/workflow-state:B] must still survive
    // platform filtering (never swallowed as an unknown platform marker).
    const probeOut = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, pathlib",
          "spec = importlib.util.spec_from_file_location('ss', pathlib.Path('.agents/hooks/session-start.py'))",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "sample = '[workflow-state:planning]\\nkeep-me\\n[/workflow-state:in_progress]\\n[codex-inline, Kilo]\\ndrop-me\\n[/codex-inline, Kilo]\\n[Antigravity]\\nkeep-agy\\n[/Antigravity]'",
          "print(mod._strip_breadcrumb_tag_blocks(sample, platform='antigravity', repo_root=pathlib.Path('.')))",
        ].join("; "),
      ],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    expect(probeOut).toContain("[workflow-state:planning]");
    expect(probeOut).toContain("keep-me");
    expect(probeOut).toContain("keep-agy");
    expect(probeOut).not.toContain("drop-me");
  });

  it("supports set-worktree, records worktree branch on start, and injects Target Worktree to sub-agents", async () => {
    await configurePlatform("antigravity", tmpDir);
    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(tmpDir, ".trellis"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis", ".developer"), "name=tester\n");

    // Initialize a git repo with a linked worktree on a separate feature branch.
    const git = (args: string[], cwd = tmpDir): string =>
      execFileSync("git", args, { cwd, encoding: "utf-8" });
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Tester"]);
    fs.writeFileSync(path.join(tmpDir, "README.md"), "hello\n");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "init"]);

    const wtDir = path.join(tmpDir, "..", `${path.basename(tmpDir)}-wt-feature`);
    try {
      git(["worktree", "add", "-q", "-b", "feature/wt-demo", wtDir]);

      const taskScript = path.join(tmpDir, ".trellis", "scripts", "task.py");
      const env = { ...process.env, TRELLIS_CONTEXT_ID: "antigravity_wt-conv" };

      // 1. Create with --worktree; start should record the worktree's branch instead of main.
      const createOut = execFileSync(
        PYTHON_CMD,
        [
          taskScript,
          "create",
          "WT demo",
          "--slug",
          "wt-demo",
          "--description",
          "Worktree integration test",
          "--worktree",
          wtDir,
        ],
        { cwd: tmpDir, env, encoding: "utf-8" },
      );
      const taskRel = createOut.trim().split("\n").pop() ?? "";
      fs.writeFileSync(
        path.join(tmpDir, taskRel, "implement.jsonl"),
        JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
      );
      fs.writeFileSync(
        path.join(tmpDir, taskRel, "check.jsonl"),
        JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
      );

      execFileSync(PYTHON_CMD, [taskScript, "start", taskRel], {
        cwd: tmpDir,
        env,
        encoding: "utf-8",
      });

      const taskJson = JSON.parse(
        fs.readFileSync(path.join(tmpDir, taskRel, "task.json"), "utf-8"),
      ) as { branch: string | null; worktree_path: string | null };
      const resolvedWt = fs.realpathSync(wtDir);
      expect(taskJson.worktree_path).toBe(resolvedWt);
      expect(taskJson.branch).toBe("feature/wt-demo");

      // 2. get_context.py prints Worktree + Branch under CURRENT TASK.
      const ctxOut = execFileSync(
        PYTHON_CMD,
        [path.join(tmpDir, ".trellis", "scripts", "get_context.py")],
        { cwd: tmpDir, env, encoding: "utf-8" },
      );
      expect(ctxOut).toContain(`Worktree: ${resolvedWt}`);
      expect(ctxOut).toContain("Branch: feature/wt-demo");

      // 3. SessionStart includes worktree=... in Current task summary.
      const ssOut = execFileSync(
        PYTHON_CMD,
        [path.join(tmpDir, ".agents", "hooks", "session-start.py")],
        {
          cwd: path.join(tmpDir, ".agents"),
          input: JSON.stringify({
            conversationId: "wt-conv",
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            hookEventName: "SessionStart",
          }),
          encoding: "utf-8",
        },
      );
      const ssJson = JSON.parse(ssOut) as {
        injectSteps: { systemMessage: { systemMessage: string } }[];
      };
      expect(ssJson.injectSteps[0]?.systemMessage.systemMessage).toContain(
        `worktree=${resolvedWt}`,
      );

      // 4. inject-subagent-context.py injects === Target Worktree ===.
      const subOut = execFileSync(
        PYTHON_CMD,
        [path.join(tmpDir, ".agents", "hooks", "inject-subagent-context.py")],
        {
          cwd: path.join(tmpDir, ".agents"),
          input: JSON.stringify({
            conversationId: "wt-conv",
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            hookEventName: "PreToolUse",
            toolCall: {
              id: "tc-wt",
              name: "invoke_subagent",
              args: {
                TypeName: "trellis-implement",
                Role: "Implementer",
                Prompt: `Active task: ${taskRel}\nImplement feature`,
              },
            },
          }),
          encoding: "utf-8",
        },
      );
      const subJson = JSON.parse(subOut) as {
        decision: string;
        overwrite: { Prompt: string };
      };
      expect(subJson.decision).toBe("allow");
      expect(subJson.overwrite.Prompt).toContain("=== Target Worktree ===");
      expect(subJson.overwrite.Prompt).toContain(`Worktree path: ${resolvedWt}`);
      expect(subJson.overwrite.Prompt).toContain(`git -C ${resolvedWt} diff`);
      expect(subJson.overwrite.Prompt).toContain("Branch: feature/wt-demo");

      // 5. set-worktree --clear clears worktree_path, warns on missing dir,
      // warns on stale branch mismatch, and aligns branch with --sync-branch.
      execFileSync(PYTHON_CMD, [taskScript, "set-worktree", taskRel, "--clear"], {
        cwd: tmpDir,
        env,
        encoding: "utf-8",
      });
      const cleared = JSON.parse(
        fs.readFileSync(path.join(tmpDir, taskRel, "task.json"), "utf-8"),
      ) as { worktree_path: string | null };
      expect(cleared.worktree_path).toBeNull();

      const missingRes = spawnSync(
        PYTHON_CMD,
        [taskScript, "set-worktree", taskRel, path.join(tmpDir, "..", "nonexistent-wt")],
        { cwd: tmpDir, env, encoding: "utf-8" },
      );
      expect(missingRes.status).toBe(0);
      expect(missingRes.stderr).toContain("does not currently exist on disk");

      execFileSync(PYTHON_CMD, [taskScript, "set-branch", taskRel, "feature/stale-main"], {
        cwd: tmpDir,
        env,
        encoding: "utf-8",
      });
      const mismatchRes = spawnSync(
        PYTHON_CMD,
        [taskScript, "set-worktree", taskRel, wtDir],
        { cwd: tmpDir, env, encoding: "utf-8" },
      );
      expect(mismatchRes.status).toBe(0);
      expect(mismatchRes.stderr).toContain("differs from worktree branch");
      const stillStale = JSON.parse(
        fs.readFileSync(path.join(tmpDir, taskRel, "task.json"), "utf-8"),
      ) as { branch: string | null; worktree_path: string | null };
      expect(stillStale.worktree_path).toBe(resolvedWt);
      expect(stillStale.branch).toBe("feature/stale-main");

      const syncRes = spawnSync(
        PYTHON_CMD,
        [taskScript, "set-worktree", taskRel, wtDir, "--sync-branch"],
        { cwd: tmpDir, env, encoding: "utf-8" },
      );
      expect(syncRes.status).toBe(0);
      const synced = JSON.parse(
        fs.readFileSync(path.join(tmpDir, taskRel, "task.json"), "utf-8"),
      ) as { branch: string | null; worktree_path: string | null };
      expect(synced.branch).toBe("feature/wt-demo");
    } finally {
      fs.rmSync(wtDir, { recursive: true, force: true });
    }
  });

  it("enforces all 3 hook fast-paths (shell prefilter, subagent SessionStart skip, PreInvocation fingerprint cache + invalidation)", async () => {
    await configurePlatform("antigravity", tmpDir);
    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(tmpDir, ".trellis"),
      { recursive: true },
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis", ".developer"), "name=tester\n");

    const hooksDir = path.join(tmpDir, ".agents", "hooks");
    const shellHook = path.join(hooksDir, "inject-shell-session-context.py");
    const sessionStartHook = path.join(hooksDir, "session-start.py");
    const workflowStateHook = path.join(hooksDir, "inject-workflow-state.py");

    // 1. Shell hook fast no-op on non-Trellis command (including unclosed quote that would hit shlex)
    const shellFastProbe = execFileSync(
      PYTHON_CMD,
      [
        "-c",
        [
          "import importlib.util, pathlib",
          `spec = importlib.util.spec_from_file_location('sh', pathlib.Path(${JSON.stringify(shellHook)}))`,
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "assert mod._mentions_trellis_session_script('python3 ./.trellis/scripts/task.py start x') is True",
          "assert mod._mentions_trellis_session_script('python3 ./.trellis/scripts/get_context.py') is True",
          "assert mod._mentions_trellis_session_script('python3 ./.trellis/scripts/add_session.py') is True",
          "assert mod._mentions_trellis_session_script('git status && pnpm test') is False",
          "print('ok')",
        ].join("; "),
      ],
      { cwd: tmpDir, encoding: "utf-8" },
    );
    expect(shellFastProbe.trim()).toBe("ok");

    const agyNoopShellOut = execFileSync(PYTHON_CMD, [shellHook], {
      cwd: path.join(tmpDir, ".agents"),
      input: JSON.stringify({
        conversationId: "conv-fast-shell",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tc-noop",
          name: "run_command",
          args: { CommandLine: "echo 'unclosed quote git status" },
        },
      }),
      encoding: "utf-8",
    });
    expect(JSON.parse(agyNoopShellOut)).toEqual({ decision: "ask" });
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", ".runtime", "shell-tickets")),
    ).toBe(false);

    const cursorNoopShellOut = execFileSync(PYTHON_CMD, [shellHook], {
      cwd: path.join(tmpDir, ".agents"),
      input: JSON.stringify({
        cursor_version: "3.1.17",
        conversation_id: "cursor-fast-shell",
        cwd: tmpDir,
        command: "git status",
        hook_event_name: "beforeShellExecution",
      }),
      encoding: "utf-8",
    });
    expect(JSON.parse(cursorNoopShellOut)).toEqual({ permission: "allow" });

    // 2. session-start.py skips Trellis sub-agent turns while preserving normal Antigravity SessionStart
    const subagentExplicitOut = execFileSync(PYTHON_CMD, [sessionStartHook], {
      cwd: path.join(tmpDir, ".agents"),
      input: JSON.stringify({
        conversationId: "conv-ss-subagent",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "SessionStart",
        agent_type: "trellis-implement",
      }),
      encoding: "utf-8",
    });
    expect(JSON.parse(subagentExplicitOut)).toEqual({});
    expect(subagentExplicitOut).not.toContain("<session-context>");

    const subagentTranscript = path.join(tmpDir, "subagent-transcript.jsonl");
    fs.writeFileSync(
      subagentTranscript,
      JSON.stringify({
        type: "SYSTEM_PROMPT",
        content: "<!-- trellis-hook-injected -->\n# Implement Agent Task",
      }) + "\n",
    );
    const subagentTranscriptOut = execFileSync(PYTHON_CMD, [sessionStartHook], {
      cwd: path.join(tmpDir, ".agents"),
      input: JSON.stringify({
        conversationId: "conv-ss-transcript",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "SessionStart",
        transcriptPath: subagentTranscript,
      }),
      encoding: "utf-8",
    });
    expect(JSON.parse(subagentTranscriptOut)).toEqual({});

    const mainTranscript = path.join(tmpDir, "main-transcript.jsonl");
    fs.writeFileSync(
      mainTranscript,
      JSON.stringify({
        type: "USER_INPUT",
        step_index: 0,
        content: "<!-- trellis-hook-injected --> quoted in user prompt",
      }) + "\n",
    );
    const mainSessionOut = execFileSync(PYTHON_CMD, [sessionStartHook], {
      cwd: path.join(tmpDir, ".agents"),
      input: JSON.stringify({
        conversationId: "conv-ss-main",
        workspacePaths: [tmpDir],
        cwd: tmpDir,
        hookEventName: "SessionStart",
        transcriptPath: mainTranscript,
      }),
      encoding: "utf-8",
    });
    const mainSessionJson = JSON.parse(mainSessionOut) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(mainSessionJson.injectSteps[0]?.systemMessage.systemMessage).toContain(
      "<session-context>",
    );

    // 3. inject-workflow-state.py PreInvocation fingerprint cache hit + immediate invalidation
    const convId = "conv-fp-invalidation";
    const taskDir = path.join(tmpDir, ".trellis", "tasks", "01-fp-demo");
    fs.mkdirSync(taskDir, { recursive: true });
    const taskJsonPath = path.join(taskDir, "task.json");
    fs.writeFileSync(
      taskJsonPath,
      JSON.stringify({ id: "01-fp-demo", title: "FP Demo", status: "planning" }),
    );
    const sessionsDir = path.join(tmpDir, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, `antigravity_${convId}.json`),
      JSON.stringify({ current_task: ".trellis/tasks/01-fp-demo" }),
    );
    const agyTurnTranscript = path.join(tmpDir, "agy-turn-transcript.jsonl");
    fs.writeFileSync(
      agyTurnTranscript,
      JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "continue" }) + "\n",
    );

    const runPreInvocation = () =>
      JSON.parse(
        execFileSync(PYTHON_CMD, [workflowStateHook], {
          cwd: path.join(tmpDir, ".agents"),
          input: JSON.stringify({
            conversationId: convId,
            workspacePaths: [tmpDir],
            cwd: tmpDir,
            transcriptPath: agyTurnTranscript,
            hookEventName: "PreInvocation",
            lastUserInput: "continue",
          }),
          encoding: "utf-8",
        }),
      ) as { injectSteps?: { systemMessage: { systemMessage: string } }[] };

    const first = runPreInvocation();
    expect(first.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(planning)",
    );

    const runtimeDir = path.join(tmpDir, ".trellis", ".runtime");
    const markerFiles = fs
      .readdirSync(runtimeDir)
      .filter((f) => f.startsWith("agy-preinvocation-") && f.endsWith(".json"));
    expect(markerFiles).toHaveLength(1);
    const markerData = JSON.parse(
      fs.readFileSync(path.join(runtimeDir, markerFiles[0] ?? ""), "utf-8"),
    ) as { stateFingerprint?: string; breadcrumbHash?: string; userTurnStep?: number };
    expect(markerData.stateFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(markerData.userTurnStep).toBe(1);

    // Cache hit within same turn & unchanged state
    expect(runPreInvocation()).toEqual({});

    // Unrelated workflow file changes stateFingerprint while breadcrumbHash stays identical -> still deduplicates
    const workflowsDir = path.join(tmpDir, ".trellis", "workflows");
    fs.mkdirSync(workflowsDir, { recursive: true });
    fs.writeFileSync(path.join(workflowsDir, "unused.md"), "# Unused\n");
    expect(runPreInvocation()).toEqual({});
    const updatedMarker = JSON.parse(
      fs.readFileSync(path.join(runtimeDir, markerFiles[0] ?? ""), "utf-8"),
    ) as { stateFingerprint?: string };
    expect(updatedMarker.stateFingerprint).not.toBe(markerData.stateFingerprint);

    // Flipping task.json planning -> in_progress invalidates fingerprint immediately mid-turn
    fs.writeFileSync(
      taskJsonPath,
      JSON.stringify({ id: "01-fp-demo", title: "FP Demo", status: "in_progress" }),
    );
    const invalidated = runPreInvocation();
    expect(invalidated.injectSteps?.[0]?.systemMessage.systemMessage).toContain(
      "(in_progress)",
    );
  });
});
