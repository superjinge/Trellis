import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ts from "typescript";

import { init } from "../src/commands/init.js";
import { update } from "../src/commands/update.js";
import { getConfiguredPlatforms } from "../src/configurators/index.js";
import { getAllScripts, workflowMdTemplate } from "../src/templates/trellis/index.js";
import { computeHash } from "../src/utils/template-hash.js";
import {
  installWorktreeBootstrapHook,
  removeWorktreeBootstrapHook,
  syncLinkedWorktreeCustomizations,
  WORKTREE_CANDIDATE_ROOT_FILES,
} from "../src/utils/worktree-bootstrap.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CLI_ROOT, "../..");
const PYTHON = process.platform === "win32" ? "python" : "python3";

function getSharedHook(name: string): string {
  return fs.readFileSync(
    path.join(CLI_ROOT, "src/templates/shared-hooks", name),
    "utf-8",
  );
}

function setupPythonWorkspace(root: string): void {
  const scriptsDir = path.join(root, ".trellis", "scripts");
  for (const [rel, content] of getAllScripts()) {
    const dest = path.join(scriptsDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content, "utf-8");
  }
  fs.mkdirSync(path.join(root, ".trellis", "tasks"), { recursive: true });
  fs.mkdirSync(path.join(root, ".trellis", "workspace", "dev"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, ".trellis", ".developer"),
    "name=dev\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "workflow.md"),
    workflowMdTemplate,
    "utf-8",
  );
  fs.writeFileSync(
    path.join(root, ".trellis", "config.yaml"),
    "default_package: app\n",
    "utf-8",
  );
  fs.mkdirSync(path.join(root, ".claude"), { recursive: true });
}

function runPy(
  cwd: string,
  scriptRel: string,
  args: string[],
  options?: { env?: Record<string, string>; stdin?: string },
) {
  return spawnSync(PYTHON, [path.join(cwd, scriptRel), ...args], {
    cwd,
    encoding: "utf-8",
    input: options?.stdin,
    env: {
      ...process.env,
      ...options?.env,
    },
  });
}

describe("0.8.0-personal.4 core framework fixes", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-080-4-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  // ---------------------------------------------------------------------------
  // P1-1: Unified Read-Only Global Skill & Trusted Context Containment Seam
  // ---------------------------------------------------------------------------
  describe("[P1-1] unified read-only global skill & trusted context containment", () => {
    it("allows ~/ global skills (including com.ai-toolbox symlinks) and rejects /etc/hosts across add-context, validate, and inject-subagent-context.py", () => {
      const fakeHome = path.join(tmpDir, "fake-home");
      const repo = path.join(tmpDir, "repo");
      setupPythonWorkspace(repo);

      // Build a real symlinked skill: ~/.gemini/config/skills/diagnosing-bugs -> ~/Library/Application Support/com.ai-toolbox/skills/diagnosing-bugs
      const toolboxSkillDir = path.join(
        fakeHome,
        "Library",
        "Application Support",
        "com.ai-toolbox",
        "skills",
        "diagnosing-bugs",
      );
      fs.mkdirSync(toolboxSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(toolboxSkillDir, "SKILL.md"),
        "# Diagnosing Bugs Skill\nUNIQUE_TOOLBOX_SKILL_BODY\n",
        "utf-8",
      );

      const geminiSkillsDir = path.join(fakeHome, ".gemini", "config", "skills");
      fs.mkdirSync(geminiSkillsDir, { recursive: true });
      fs.symlinkSync(
        toolboxSkillDir,
        path.join(geminiSkillsDir, "diagnosing-bugs"),
      );

      const claudeSkillDir = path.join(fakeHome, ".claude", "skills", "tdd");
      fs.mkdirSync(claudeSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(claudeSkillDir, "SKILL.md"),
        "# TDD Skill\nUNIQUE_CLAUDE_SKILL_BODY\n",
        "utf-8",
      );

      // Disallowed external file outside project + outside skill roots
      const outsideFile = path.join(tmpDir, "outside-secret.txt");
      fs.writeFileSync(outsideFile, "TOP_SECRET_OUTSIDE\n", "utf-8");

      // Trusted custom dir via context_injection.trusted_context_dirs
      const trustedDir = path.join(tmpDir, "trusted-notes");
      fs.mkdirSync(trustedDir, { recursive: true });
      fs.writeFileSync(
        path.join(trustedDir, "guide.md"),
        "# Trusted Guide\nUNIQUE_TRUSTED_DIR_BODY\n",
        "utf-8",
      );
      fs.writeFileSync(
        path.join(repo, ".trellis", "config.yaml"),
        `context_injection:\n  trusted_context_dirs:\n    - "${trustedDir}"\n`,
        "utf-8",
      );

      const taskDir = path.join(repo, ".trellis", "tasks", "12-27-skill-ctx");
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, "task.json"),
        JSON.stringify({
          id: "skill-ctx",
          name: "skill-ctx",
          title: "Skill Context",
          status: "in_progress",
        }),
        "utf-8",
      );
      fs.writeFileSync(path.join(taskDir, "prd.md"), "# PRD\n", "utf-8");
      fs.writeFileSync(path.join(taskDir, "implement.jsonl"), "", "utf-8");
      fs.writeFileSync(path.join(taskDir, "check.jsonl"), "", "utf-8");

      const env = { HOME: fakeHome, USERPROFILE: fakeHome };

      // 1. Disallowed external path rejected upfront by add-context (rc=1)
      const badAdd = runPy(
        repo,
        ".trellis/scripts/task.py",
        ["add-context", taskDir, "implement", outsideFile, "escape attempt"],
        { env },
      );
      expect(badAdd.status).toBe(1);
      expect(badAdd.stdout + badAdd.stderr).toMatch(/outside allowed context roots/i);

      // 2. Valid global skill paths + trusted_context_dirs pass add-context
      const add1 = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "add-context",
          taskDir,
          "implement",
          "~/.gemini/config/skills/diagnosing-bugs/SKILL.md",
          "bug skill",
        ],
        { env },
      );
      expect(add1.status).toBe(0);

      const add2 = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "add-context",
          taskDir,
          "implement",
          "~/.claude/skills/tdd/SKILL.md",
          "tdd skill",
        ],
        { env },
      );
      expect(add2.status).toBe(0);

      const add3 = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "add-context",
          taskDir,
          "check",
          path.join(trustedDir, "guide.md"),
          "trusted guide",
        ],
        { env },
      );
      expect(add3.status).toBe(0);

      // 3. validate passes (rc=0)
      const valOk = runPy(repo, ".trellis/scripts/task.py", ["validate", taskDir], {
        env,
      });
      expect(valOk.status).toBe(0);

      // 4. inject-subagent-context.py genuinely injects BOTH skill bodies
      const hookPath = path.join(
        repo,
        ".agents",
        "hooks",
        "inject-subagent-context.py",
      );
      fs.mkdirSync(path.dirname(hookPath), { recursive: true });
      fs.writeFileSync(
        path.join(path.dirname(hookPath), "_hook_runtime.py"),
        getSharedHook("_hook_runtime.py"),
        "utf-8",
      );
      fs.writeFileSync(
        hookPath,
        getSharedHook("inject-subagent-context.py"),
        "utf-8",
      );

      // Bind active session pointer
      const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionsDir, "antigravity_conv-1.json"),
        JSON.stringify({
          current_task: ".trellis/tasks/12-27-skill-ctx",
          updated_at: "2026-12-27T00:00:00Z",
        }),
        "utf-8",
      );

      const hookRes = spawnSync(PYTHON, [hookPath], {
        cwd: repo,
        encoding: "utf-8",
        env: { ...process.env, ...env },
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-1",
          cwd: repo,
          workspacePaths: [repo],
          toolCall: {
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Prompt: "Implement fix",
            },
          },
        }),
      });
      expect(hookRes.status).toBe(0);
      const outJson = JSON.parse(hookRes.stdout);
      const injectedPrompt = outJson?.overwrite?.Prompt ?? "";
      expect(injectedPrompt).toContain("UNIQUE_TOOLBOX_SKILL_BODY");
      expect(injectedPrompt).toContain("UNIQUE_CLAUDE_SKILL_BODY");
      expect(injectedPrompt).not.toContain("TOP_SECRET_OUTSIDE");

      // 5. Hand-edited disallowed entry fails validate (rc=1) AND emits stderr WARN in hook
      fs.appendFileSync(
        path.join(taskDir, "implement.jsonl"),
        JSON.stringify({ file: outsideFile, reason: "sneaky" }) + "\n",
        "utf-8",
      );
      const valBad = runPy(repo, ".trellis/scripts/task.py", ["validate", taskDir], {
        env,
      });
      expect(valBad.status).toBe(1);
      expect(valBad.stdout).toMatch(/outside allowed context roots/i);

      const hookResBad = spawnSync(PYTHON, [hookPath], {
        cwd: repo,
        encoding: "utf-8",
        env: { ...process.env, ...env },
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: "conv-1",
          cwd: repo,
          workspacePaths: [repo],
          toolCall: {
            name: "invoke_subagent",
            args: {
              TypeName: "trellis-implement",
              Prompt: "Implement fix",
            },
          },
        }),
      });
      expect(hookResBad.status).toBe(0);
      expect(hookResBad.stderr).toContain("[inject-subagent-context] WARN:");
      expect(hookResBad.stderr).toContain("outside allowed context roots");
      expect(hookResBad.stdout).not.toContain("TOP_SECRET_OUTSIDE");
    });
  });

  // ---------------------------------------------------------------------------
  // P1-2 & P2-4: guard-workflow-write.py hash lookup & .template-hashes.json deny
  // ---------------------------------------------------------------------------
  describe("[P1-2 & P2-4] guard-workflow-write.py v2 hashes lookup & template-hashes deny", () => {
    it("detects v2 hashes key on .trellis/workflow.md and denies direct writes to .trellis/.template-hashes.json", () => {
      const repo = path.join(tmpDir, "repo");
      setupPythonWorkspace(repo);
      const hookPath = path.join(
        repo,
        ".agents",
        "hooks",
        "guard-workflow-write.py",
      );
      const claudeHookPath = path.join(
        repo,
        ".claude",
        "hooks",
        "guard-workflow-write.py",
      );
      fs.mkdirSync(path.dirname(hookPath), { recursive: true });
      fs.mkdirSync(path.dirname(claudeHookPath), { recursive: true });
      const runtimeSrc = getSharedHook("_hook_runtime.py");
      const guardSrc = getSharedHook("guard-workflow-write.py");
      fs.writeFileSync(path.join(path.dirname(hookPath), "_hook_runtime.py"), runtimeSrc, "utf-8");
      fs.writeFileSync(path.join(path.dirname(claudeHookPath), "_hook_runtime.py"), runtimeSrc, "utf-8");
      fs.writeFileSync(hookPath, guardSrc, "utf-8");
      fs.writeFileSync(claudeHookPath, guardSrc, "utf-8");

      // Write real v2 `.template-hashes.json` format (`hashes`, not `files`)
      const hashFile = path.join(repo, ".trellis", ".template-hashes.json");
      fs.writeFileSync(
        hashFile,
        JSON.stringify({
          __version: 2,
          hashes: {
            ".trellis/workflow.md": computeHash(workflowMdTemplate),
          },
        }),
        "utf-8",
      );

      // 1. Valid edit to hash-tracked .trellis/workflow.md -> force_ask (AGY) / ask (Claude)
      const wfPath = path.join(repo, ".trellis", "workflow.md");
      const agyWf = spawnSync(PYTHON, [hookPath], {
        cwd: repo,
        encoding: "utf-8",
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          cwd: repo,
          workspacePaths: [repo],
          toolCall: {
            name: "edit_file",
            args: {
              Path: wfPath,
              Target: "## Phase Index",
              Replacement: "## Phase Index",
            },
          },
        }),
      });
      expect(agyWf.status).toBe(0);
      expect(JSON.parse(agyWf.stdout).decision).toBe("force_ask");

      const claudeWf = spawnSync(PYTHON, [claudeHookPath], {
        cwd: repo,
        encoding: "utf-8",
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_name: "Edit",
          tool_input: {
            file_path: wfPath,
            old_string: "## Phase Index",
            new_string: "## Phase Index",
          },
        }),
      });
      expect(claudeWf.status).toBe(0);
      expect(
        JSON.parse(claudeWf.stdout)?.hookSpecificOutput?.permissionDecision,
      ).toBe("ask");

      // 2. Direct write to .trellis/.template-hashes.json -> deny on both AGY and Claude
      const agyHash = spawnSync(PYTHON, [hookPath], {
        cwd: repo,
        encoding: "utf-8",
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          cwd: repo,
          workspacePaths: [repo],
          toolCall: {
            name: "write_file",
            args: {
              Path: hashFile,
              Content: "{}",
            },
          },
        }),
      });
      expect(agyHash.status).toBe(0);
      expect(JSON.parse(agyHash.stdout).decision).toBe("deny");

      const claudeHash = spawnSync(PYTHON, [claudeHookPath], {
        cwd: repo,
        encoding: "utf-8",
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: repo,
          tool_name: "Write",
          tool_input: {
            file_path: hashFile,
            content: "{}",
          },
        }),
      });
      expect(claudeHash.status).toBe(0);
      expect(
        JSON.parse(claudeHash.stdout)?.hookSpecificOutput?.permissionDecision,
      ).toBe("deny");
    });
  });

  // ---------------------------------------------------------------------------
  // P1-3: truncate_utf8 / truncateUtf8 off-by-one UTF-8 corruption (all 3 copies)
  // ---------------------------------------------------------------------------
  describe("[P1-3] truncate_utf8 / truncateUtf8 preserves complete multi-byte chars at cap", () => {
    it("handles 2/3/4-byte UTF-8 chars across cap-2..cap+2 in Python hook, Pi TS, and OpenCode JS", async () => {
      // 1. Python hook
      const hookSrc = getSharedHook("inject-subagent-context.py");
      const hookPath = path.join(tmpDir, "inject-subagent-context.py");
      fs.writeFileSync(path.join(tmpDir, "_hook_runtime.py"), getSharedHook("_hook_runtime.py"), "utf-8");
      fs.writeFileSync(hookPath, hookSrc, "utf-8");

      const pyCheck = spawnSync(
        PYTHON,
        [
          "-c",
          `
import importlib.util, json
spec = importlib.util.spec_from_file_location("h", ${JSON.stringify(hookPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = [
    ("2byte", ("a" * 32766 + "é" + "extra").encode("utf-8"), 32768, "a" * 32766 + "é"),
    ("3byte", ("a" * 32765 + "容" + "extra").encode("utf-8"), 32768, "a" * 32765 + "容"),
    ("4byte", ("a" * 32764 + "🚀" + "extra").encode("utf-8"), 32768, "a" * 32764 + "🚀"),
]
for name, data, cap, expected_at_cap in cases:
    out_exact = mod.truncate_utf8(data, cap)
    assert len(out_exact) == cap, f"{name} len={len(out_exact)}"
    assert out_exact.decode("utf-8", errors="strict") == expected_at_cap
    for delta in (-2, -1, 0, 1, 2):
        out = mod.truncate_utf8(data, cap + delta)
        assert len(out) <= cap + delta
        decoded = out.decode("utf-8", errors="strict")
        assert "\\ufffd" not in decoded
print("PY_OK")
`,
        ],
        { encoding: "utf-8" },
      );
      expect(pyCheck.status, pyCheck.stderr).toBe(0);
      expect(pyCheck.stdout.trim()).toBe("PY_OK");

      // 2. OpenCode JS mirror
      const openCodeModuleUrl = pathToFileURL(
        path.join(
          CLI_ROOT,
          "src/templates/opencode/lib/trellis-context.js",
        ),
      ).href;
      const openCodeMod = (await import(openCodeModuleUrl)) as {
        truncateUtf8: (buf: Buffer, cap: number) => Buffer;
      };

      // 3. Pi TS mirror
      const piSrc = fs.readFileSync(
        path.join(CLI_ROOT, "src/templates/pi/extensions/trellis/index.ts.txt"),
        "utf-8",
      );
      const piTranspiled = ts.transpileModule(
        `${piSrc}\nexport { truncateUtf8 };`,
        {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
          },
        },
      );
      const piMod: { exports: { truncateUtf8?: (buf: Buffer, cap: number) => Buffer } } = {
        exports: {},
      };
      const piFn = new Function("require", "module", "exports", piTranspiled.outputText);
      const { createRequire } = await import("node:module");
      piFn(createRequire(import.meta.url), piMod, piMod.exports);
      const piTruncateUtf8 = piMod.exports.truncateUtf8;
      if (!piTruncateUtf8) {
        throw new Error("Expected truncateUtf8 export from Pi extension");
      }

      const cases: [string, Buffer, number, string][] = [
        [
          "2byte",
          Buffer.from("a".repeat(32766) + "é" + "extra", "utf-8"),
          32768,
          "a".repeat(32766) + "é",
        ],
        [
          "3byte",
          Buffer.from("a".repeat(32765) + "容" + "extra", "utf-8"),
          32768,
          "a".repeat(32765) + "容",
        ],
        [
          "4byte",
          Buffer.from("a".repeat(32764) + "🚀" + "extra", "utf-8"),
          32768,
          "a".repeat(32764) + "🚀",
        ],
      ];

      for (const fn of [openCodeMod.truncateUtf8, piTruncateUtf8]) {
        for (const [, data, cap, expectedAtCap] of cases) {
          const exact = fn(data, cap);
          expect(exact.length).toBe(cap);
          expect(exact.toString("utf-8")).toBe(expectedAtCap);
          expect(exact.toString("utf-8")).not.toContain("\ufffd");

          for (const delta of [-2, -1, 0, 1, 2]) {
            const out = fn(data, cap + delta);
            expect(out.length).toBeLessThanOrEqual(cap + delta);
            expect(out.toString("utf-8")).not.toContain("\ufffd");
          }
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // P1-4 & P2-5: inject-shell-session-context.py inline-Python guard & lazy imports
  // ---------------------------------------------------------------------------
  describe("[P1-4 & P2-5] inject-shell-session-context.py blocks inline Python in AGY child sessions", () => {
    it("denies python3 -c common.task_store / -m task / -m add_session and keeps non-trellis fast path lean", () => {
      const repo = path.join(tmpDir, "repo");
      setupPythonWorkspace(repo);
      const hookPath = path.join(
        repo,
        ".agents",
        "hooks",
        "inject-shell-session-context.py",
      );
      fs.mkdirSync(path.dirname(hookPath), { recursive: true });
      fs.writeFileSync(
        path.join(path.dirname(hookPath), "_hook_runtime.py"),
        getSharedHook("_hook_runtime.py"),
        "utf-8",
      );
      fs.writeFileSync(
        hookPath,
        getSharedHook("inject-shell-session-context.py"),
        "utf-8",
      );

      const blockedCommands = [
        "python3 -c 'import common.task_store'",
        "python3 -c 'import task_store'",
        "python3 -c 'import common.active_task'",
        "python3 -m task create 'x' -d 'y'",
        "python3 -m add_session",
      ];

      for (const cmd of blockedCommands) {
        const res = spawnSync(PYTHON, [hookPath], {
          cwd: repo,
          encoding: "utf-8",
          input: JSON.stringify({
            hookEventName: "PreToolUse",
            cwd: repo,
            workspacePaths: [repo],
            agent_type: "swarm_worker",
            toolCall: {
              name: "run_command",
              args: { CommandLine: cmd },
            },
          }),
        });
        expect(res.status, `cmd=${cmd} stderr=${res.stderr}`).toBe(0);
        const out = JSON.parse(res.stdout);
        expect(out.decision, `cmd=${cmd}`).toBe("deny");
      }

      // Fast-path non-trellis command: returns ask without importing heavy modules
      const fastRes = spawnSync(
        PYTHON,
        [
          "-c",
          `
import io, json, sys
sys.argv = [${JSON.stringify(hookPath)}]
sys.stdin = io.StringIO(json.dumps({
    "hookEventName": "PreToolUse",
    "cwd": ${JSON.stringify(repo)},
    "workspacePaths": [${JSON.stringify(repo)}],
    "toolCall": {"name": "run_command", "args": {"CommandLine": "ls -la"}}
}))
before = set(sys.modules.keys())
import importlib.util
spec = importlib.util.spec_from_file_location("sh_hook", ${JSON.stringify(hookPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
rc = mod.main()
after = set(sys.modules.keys()) - before
assert rc == 0
for heavy in ("subprocess", "shlex", "hashlib", "threading", "queue"):
    assert heavy not in after, f"heavy module imported on fast path: {heavy}"
print("FAST_OK")
`,
        ],
        { cwd: repo, encoding: "utf-8" },
      );
      expect(fastRes.status, fastRes.stderr).toBe(0);
      expect(fastRes.stdout).toContain('{"decision": "ask"}');
      expect(fastRes.stdout).toContain("FAST_OK");
    });
  });

  // ---------------------------------------------------------------------------
  // P1-5 & P2-6: require_context_manifests: false in validate & CLI polish
  // ---------------------------------------------------------------------------
  describe("[P1-5 & P2-6] verify-only validate, task.py workflow inspection, and get_context.py polish", () => {
    it("allows empty jsonl in validate when require_context_manifests is false, prints current workflow on no-arg task.py workflow, and polishes get_context.py", () => {
      const repo = path.join(tmpDir, "repo");
      setupPythonWorkspace(repo);
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });

      // Install a verify-only workflow with require_context_manifests: false
      const wfDir = path.join(repo, ".trellis", "workflows");
      fs.mkdirSync(wfDir, { recursive: true });
      const verifyOnlyWf = `---
name: verify-only
require_context_manifests: false
---
${workflowMdTemplate}`;
      fs.writeFileSync(path.join(wfDir, "verify-only.md"), verifyOnlyWf, "utf-8");

      const env = { TRELLIS_CONTEXT_ID: "claude_test-sess" };

      // Create task with --workflow verify-only
      const createRes = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "create",
          "Verify task",
          "--description",
          "Run verification only",
          "--slug",
          "verify-task",
          "--workflow",
          "verify-only",
        ],
        { env },
      );
      expect(createRes.status, createRes.stderr).toBe(0);
      expect(createRes.stderr).toContain("require_context_manifests: false");
      const taskRel = createRes.stdout.trim();

      // task.py validate passes with 0 errors on empty manifests
      const valRes = runPy(repo, ".trellis/scripts/task.py", ["validate", taskRel], {
        env,
      });
      expect(valRes.status, valRes.stdout + valRes.stderr).toBe(0);
      expect(valRes.stdout).toContain("empty manifest allowed by workflow");

      // task.py start prints tailored hint (not misleading jsonl injection prompt)
      const startRes = runPy(repo, ".trellis/scripts/task.py", ["start", taskRel], {
        env,
      });
      expect(startRes.status, startRes.stdout + startRes.stderr).toBe(0);
      expect(startRes.stdout).toContain(
        "Active workflow does not require JSONL context manifests",
      );

      // task.py workflow with no args prints current effective workflow + source and exits 0
      const wfShow = runPy(repo, ".trellis/scripts/task.py", ["workflow"], {
        env,
      });
      expect(wfShow.status, wfShow.stdout + wfShow.stderr).toBe(0);
      expect(wfShow.stdout).toContain("Current workflow: verify-only");
      expect(wfShow.stdout).toContain("Source: task");
      expect(wfShow.stdout).toContain(".trellis/workflows/verify-only.md");

      // Switching an in_progress verify-only task into a manifest-required workflow
      // with empty manifests emits a non-blocking [WARN] (rc=0)
      fs.writeFileSync(path.join(wfDir, "deep-craft.md"), workflowMdTemplate, "utf-8");
      const wfSwitch = runPy(
        repo,
        ".trellis/scripts/task.py",
        ["workflow", "deep-craft"],
        { env },
      );
      expect(wfSwitch.status, wfSwitch.stdout + wfSwitch.stderr).toBe(0);
      expect(wfSwitch.stdout).toContain("[WARN]");
      expect(wfSwitch.stdout).toContain("implement.jsonl and check.jsonl");
      expect(wfSwitch.stdout).toContain("task.py add-context");
      // Switch back to verify-only so downstream assertions keep original fixture state
      expect(
        runPy(repo, ".trellis/scripts/task.py", ["workflow", "verify-only"], { env }).status,
      ).toBe(0);

      // Parent task in planning with in_progress child displays (active) in get_context.py
      const parentCreate = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "create",
          "Parent Epic",
          "--description",
          "Parent task",
          "--slug",
          "parent-epic",
          "--no-start",
        ],
        { env },
      );
      expect(parentCreate.status).toBe(0);
      const parentRel = parentCreate.stdout.trim();
      const childCreate = runPy(
        repo,
        ".trellis/scripts/task.py",
        [
          "create",
          "Child Slice",
          "--description",
          "Child task",
          "--slug",
          "child-slice",
          "--parent",
          parentRel,
          "--no-start",
        ],
        { env },
      );
      expect(childCreate.status).toBe(0);
      const childRel = childCreate.stdout.trim();
      const childJsonPath = path.join(repo, childRel, "task.json");
      const childJson = JSON.parse(fs.readFileSync(childJsonPath, "utf-8"));
      childJson.status = "in_progress";
      fs.writeFileSync(childJsonPath, JSON.stringify(childJson), "utf-8");

      const ctxParent = runPy(repo, ".trellis/scripts/get_context.py", [], {
        env,
      });
      expect(ctxParent.status).toBe(0);
      expect(ctxParent.stdout).toMatch(/parent-epic\/ \(active\)/);
      expect(ctxParent.stdout).toMatch(/Parent Epic \(active\)/);

      // Corrupt task.json: single [WARN] on stderr + State: unreadable under ## CURRENT TASK
      fs.writeFileSync(
        path.join(repo, taskRel, "task.json"),
        "{ invalid json",
        "utf-8",
      );
      const ctxCorrupt = runPy(repo, ".trellis/scripts/get_context.py", [], {
        env,
      });
      expect(ctxCorrupt.status).toBe(0);
      const warnCount = (ctxCorrupt.stderr.match(/\[WARN\] Skipping task/g) || [])
        .length;
      expect(warnCount).toBe(1);
      expect(ctxCorrupt.stdout).toContain("State: unreadable");

      // Stale active task directory: State: stale under ## CURRENT TASK
      fs.rmSync(path.join(repo, taskRel), { recursive: true, force: true });
      const ctxStale = runPy(repo, ".trellis/scripts/get_context.py", [], {
        env,
      });
      expect(ctxStale.status).toBe(0);
      expect(ctxStale.stdout).toContain("State: stale");
    });
  });

  // ---------------------------------------------------------------------------
  // P1-6: needsCodexUpgrade false positive & deleted-platform resurrection
  // ---------------------------------------------------------------------------
  describe("[P1-6] deleted-platform guard & needsCodexUpgrade false-positive prevention", () => {
    let origCwd: string;

    beforeEach(() => {
      origCwd = process.cwd();
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false }));
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      process.chdir(origCwd);
    });

    it("omits deleted .qoder/ and .codex/ from getConfiguredPlatforms and never resurrects them on update", async () => {
      const repo = path.join(tmpDir, "repo");
      fs.mkdirSync(repo, { recursive: true });
      process.chdir(repo);

      await init({
        yes: true,
        force: true,
        claude: true,
        qoder: true,
        codex: true,
      });

      expect(getConfiguredPlatforms(repo).has("qoder")).toBe(true);
      expect(getConfiguredPlatforms(repo).has("codex")).toBe(true);
      expect(getConfiguredPlatforms(repo).has("claude-code")).toBe(true);

      // User deletes entire .qoder/ and .codex/ directories
      fs.rmSync(path.join(repo, ".qoder"), { recursive: true, force: true });
      fs.rmSync(path.join(repo, ".codex"), { recursive: true, force: true });

      expect(getConfiguredPlatforms(repo).has("qoder")).toBe(false);
      expect(getConfiguredPlatforms(repo).has("codex")).toBe(false);
      expect(getConfiguredPlatforms(repo).has("claude-code")).toBe(true);

      // Update must NOT resurrect .qoder/ or .codex/ or print "Legacy Codex detected"
      await update({ dryRun: true });
      const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(logs).not.toContain("Legacy Codex detected");
      expect(logs).not.toContain(".qoder/");
      expect(logs).not.toContain(".codex/");

      await update({ skipAll: true });
      expect(fs.existsSync(path.join(repo, ".qoder"))).toBe(false);
      expect(fs.existsSync(path.join(repo, ".codex"))).toBe(false);
    });

    it("keeps antigravity configured when .agent/ is removed if .agents/ exists, and does not trigger Legacy Codex when .agents/hooks.json + symlinked .agents/skills exist", async () => {
      const repo = path.join(tmpDir, "repo-agy");
      fs.mkdirSync(repo, { recursive: true });
      process.chdir(repo);

      await init({ yes: true, force: true, antigravity: true });
      expect(getConfiguredPlatforms(repo).has("antigravity")).toBe(true);

      // Delete .agent/ while keeping .agents/
      fs.rmSync(path.join(repo, ".agent"), { recursive: true, force: true });
      expect(getConfiguredPlatforms(repo).has("antigravity")).toBe(true);

      // Replace .agents/skills with a symlink and seed legacy codex marker hashes
      const sharedSkills = path.join(tmpDir, "shared-skills");
      fs.mkdirSync(sharedSkills, { recursive: true });
      fs.rmSync(path.join(repo, ".agents", "skills"), {
        recursive: true,
        force: true,
      });
      fs.symlinkSync(sharedSkills, path.join(repo, ".agents", "skills"));
      const hashesPath = path.join(repo, ".trellis", ".template-hashes.json");
      const parsed = JSON.parse(fs.readFileSync(hashesPath, "utf-8"));
      parsed.hashes[".agents/skills/trellis-continue/SKILL.md"] = "deadbeef";
      fs.writeFileSync(hashesPath, JSON.stringify(parsed, null, 2), "utf-8");

      await update({ dryRun: true });
      const logs = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(logs).not.toContain("Legacy Codex detected");
    });
  });

  // ---------------------------------------------------------------------------
  // Worktree bootstrap root instruction files (AGENTS.md, etc.)
  // ---------------------------------------------------------------------------
  describe("[worktree-bootstrap] gitignored root instruction file symlinking", () => {
    it("auto-symlinks gitignored AGENTS.md via both syncLinkedWorktreeCustomizations and post-checkout hook while leaving tracked CLAUDE.md untouched and cleaning up on uninstall", () => {
      expect(WORKTREE_CANDIDATE_ROOT_FILES).toEqual([
        "AGENTS.md",
        "CLAUDE.md",
        "CLAUDE.local.md",
        "GEMINI.md",
        ".github/copilot-instructions.md",
      ]);

      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
      const repo = path.join(tmpDir, "wt-main");
      const wt1 = path.join(tmpDir, "wt-linked-1");
      const wt2 = path.join(tmpDir, "wt-linked-2");
      fs.mkdirSync(repo, { recursive: true });

      execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe", env: gitEnv });
      fs.writeFileSync(path.join(repo, ".gitignore"), "AGENTS.md\n", "utf-8");
      fs.writeFileSync(path.join(repo, "CLAUDE.md"), "# Tracked CLAUDE\n", "utf-8");
      execFileSync("git", ["add", ".gitignore", "CLAUDE.md"], { cwd: repo, stdio: "pipe", env: gitEnv });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe", env: gitEnv });

      // Gitignored AGENTS.md in main checkout
      fs.writeFileSync(path.join(repo, "AGENTS.md"), "# Local AGENTS\n", "utf-8");

      // 1. Existing linked worktree synced via syncLinkedWorktreeCustomizations
      execFileSync("git", ["worktree", "add", "-b", "feat-1", wt1], {
        cwd: repo,
        stdio: "pipe",
        env: gitEnv,
      });
      expect(fs.existsSync(path.join(wt1, "AGENTS.md"))).toBe(false);

      const syncRes = syncLinkedWorktreeCustomizations(repo);
      expect(syncRes.createdSymlinks.some((p) => p.endsWith("/AGENTS.md"))).toBe(true);
      expect(fs.lstatSync(path.join(wt1, "AGENTS.md")).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(path.join(wt1, "AGENTS.md"))).toBe(
        fs.realpathSync(path.join(repo, "AGENTS.md")),
      );
      expect(fs.lstatSync(path.join(wt1, "CLAUDE.md")).isSymbolicLink()).toBe(false);
      expect(
        execFileSync("git", ["-C", wt1, "status", "--porcelain"], {
          encoding: "utf-8",
        }).trim(),
      ).toBe("");

      // 2. New linked worktree auto-bootstrapped via installed post-checkout hook
      const hookRes = installWorktreeBootstrapHook(repo);
      expect(hookRes.installed).toBe(true);
      execFileSync("git", ["worktree", "add", "-b", "feat-2", wt2], {
        cwd: repo,
        stdio: "pipe",
        env: gitEnv,
      });
      expect(fs.lstatSync(path.join(wt2, "AGENTS.md")).isSymbolicLink()).toBe(true);
      expect(fs.realpathSync(path.join(wt2, "AGENTS.md"))).toBe(
        fs.realpathSync(path.join(repo, "AGENTS.md")),
      );
      expect(fs.lstatSync(path.join(wt2, "CLAUDE.md")).isSymbolicLink()).toBe(false);
      expect(
        execFileSync("git", ["-C", wt2, "status", "--porcelain"], {
          encoding: "utf-8",
        }).trim(),
      ).toBe("");

      // 3. Uninstall / removeWorktreeBootstrapHook cleans managed AGENTS.md symlinks without touching tracked CLAUDE.md
      const rmRes = removeWorktreeBootstrapHook(repo);
      expect(rmRes.removed).toBe(true);
      expect(fs.existsSync(path.join(wt1, "AGENTS.md"))).toBe(false);
      expect(fs.existsSync(path.join(wt2, "AGENTS.md"))).toBe(false);
      expect(fs.existsSync(path.join(wt1, "CLAUDE.md"))).toBe(true);
      expect(fs.existsSync(path.join(wt2, "CLAUDE.md"))).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // P2-2: workflow.md template polish & parity
  // ---------------------------------------------------------------------------
  describe("[P2-2] workflow.md polish", () => {
    it("removes stale _example seed text and broken workflow-state-contract.md reference while keeping native template in sync", () => {
      const bundled = fs.readFileSync(
        path.join(CLI_ROOT, "src/templates/trellis/workflow.md"),
        "utf-8",
      );
      const marketplace = fs.readFileSync(
        path.join(REPO_ROOT, "marketplace/workflows/native/workflow.md"),
        "utf-8",
      );
      expect(bundled).toBe(marketplace);
      expect(bundled).not.toContain("workflow-state-contract.md");
      expect(bundled).not.toContain("seeded on `task create` with a single self-describing `_example` line");
      expect(bundled).toContain("~/.gemini/config/skills/<name>/SKILL.md");
    });
  });
});
