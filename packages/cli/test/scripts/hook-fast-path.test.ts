import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const SHARED_HOOKS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/shared-hooks",
);
const SCRIPTS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/trellis/scripts",
);
const PY = process.platform === "win32" ? "python" : "python3";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batch 1 hook and git hot-path optimizations", () => {
  it("main_worktree_root short-circuits main checkouts without spawning git and resolves linked worktrees", () => {
    const mainRepo = makeTempDir("trellis-git-main-");
    const wtDir = path.join(makeTempDir("trellis-git-wt-"), "linked");
    const bareDir = makeTempDir("trellis-git-bare-");

    execFileSync("git", ["init", "-b", "main"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: mainRepo, stdio: "ignore" });
    fs.writeFileSync(path.join(mainRepo, "a.txt"), "hello\n", "utf-8");
    execFileSync("git", ["add", "a.txt"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["worktree", "add", "-b", "wt-branch", wtDir], { cwd: mainRepo, stdio: "ignore" });
    execFileSync("git", ["init", "--bare"], { cwd: bareDir, stdio: "ignore" });

    const subDir = path.join(wtDir, "nested");
    fs.mkdirSync(subDir, { recursive: true });

    const out = execFileSync(
      PY,
      [
        "-c",
        [
          "import json, os, sys",
          "from pathlib import Path",
          `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
          "from common import git as g",
          "calls = []",
          "orig = g.run_git",
          "def spy(*a, **kw):",
          "    calls.append(a[0])",
          "    return orig(*a, **kw)",
          "g.run_git = spy",
          `main_repo = Path(${JSON.stringify(mainRepo)}).resolve()`,
          `wt = Path(${JSON.stringify(wtDir)}).resolve()`,
          `sub = Path(${JSON.stringify(subDir)}).resolve()`,
          `bare = Path(${JSON.stringify(bareDir)}).resolve()`,
          "r_main = g.main_worktree_root(main_repo)",
          "main_calls = len(calls)",
          "r_wt = g.main_worktree_root(wt)",
          "r_sub = g.main_worktree_root(sub)",
          "r_bare = g.main_worktree_root(bare)",
          "g._MAIN_WORKTREE_CACHE.clear()",
          "calls.clear()",
          "os.environ['GIT_DIR'] = str(main_repo / '.git')",
          "os.environ['GIT_WORK_TREE'] = str(main_repo)",
          "r_env = g.main_worktree_root(main_repo)",
          "env_calls = len(calls)",
          "print(json.dumps({",
          "  'main_is_none': r_main is None,",
          "  'main_calls': main_calls,",
          "  'wt_matches': r_wt == main_repo,",
          "  'sub_matches': r_sub == main_repo,",
          "  'bare_is_none': r_bare is None,",
          "  'env_is_none': r_env is None,",
          "  'env_calls': env_calls,",
          "}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );

    expect(JSON.parse(out.trim())).toEqual({
      main_is_none: true,
      main_calls: 0,
      wt_matches: true,
      sub_matches: true,
      bare_is_none: true,
      env_is_none: true,
      env_calls: 2,
    });
  });

  it("session-start._format_git_state parses normal, dirty, unborn, and detached states in one git call", () => {
    const unborn = makeTempDir("trellis-ss-unborn-");
    execFileSync("git", ["init", "-b", "feature/unborn"], { cwd: unborn, stdio: "ignore" });
    fs.writeFileSync(path.join(unborn, "x.txt"), "1\n", "utf-8");

    const normal = makeTempDir("trellis-ss-normal-");
    execFileSync("git", ["init", "-b", "main"], { cwd: normal, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: normal, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: normal, stdio: "ignore" });
    fs.writeFileSync(path.join(normal, "f.txt"), "a\n", "utf-8");
    execFileSync("git", ["add", "f.txt"], { cwd: normal, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: normal, stdio: "ignore" });

    const out = execFileSync(
      PY,
      [
        "-c",
        [
          "import importlib.util, json, sys",
          "from pathlib import Path",
          `hook = Path(${JSON.stringify(path.join(SHARED_HOOKS_DIR, "session-start.py"))})`,
          "spec = importlib.util.spec_from_file_location('ss_mod', hook)",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "calls = []",
          "orig = mod._run_git",
          "def spy(root, args):",
          "    calls.append(args)",
          "    return orig(root, args)",
          "mod._run_git = spy",
          `unborn = Path(${JSON.stringify(unborn)})`,
          `normal = Path(${JSON.stringify(normal)})`,
          "s_unborn = mod._format_git_state(unborn)",
          "s_clean = mod._format_git_state(normal)",
          "(normal / 'f.txt').write_text('b\\n', encoding='utf-8')",
          "(normal / 'new.txt').write_text('c\\n', encoding='utf-8')",
          "s_dirty = mod._format_git_state(normal)",
          "print(json.dumps({'unborn': s_unborn, 'clean': s_clean, 'dirty': s_dirty, 'calls': len(calls)}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );

    const parsed = JSON.parse(out.trim()) as {
      unborn: string;
      clean: string;
      dirty: string;
      calls: number;
    };
    expect(parsed.unborn).toBe("Git: branch feature/unborn; dirty 1 paths.");
    expect(parsed.clean).toBe("Git: branch main; clean.");
    expect(parsed.dirty).toBe("Git: branch main; dirty 2 paths.");
    expect(parsed.calls).toBe(3);

    execFileSync("git", ["checkout", "--", "f.txt"], { cwd: normal, stdio: "ignore" });
    fs.unlinkSync(path.join(normal, "new.txt"));
    execFileSync("git", ["checkout", "--detach", "HEAD"], { cwd: normal, stdio: "ignore" });
    const detachedOut = execFileSync(
      PY,
      [
        "-c",
        [
          "import importlib.util",
          "from pathlib import Path",
          `hook = Path(${JSON.stringify(path.join(SHARED_HOOKS_DIR, "session-start.py"))})`,
          "spec = importlib.util.spec_from_file_location('ss_mod', hook)",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          `print(mod._format_git_state(Path(${JSON.stringify(normal)})))`,
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    expect(detachedOut.trim()).toBe("Git: branch (detached); clean.");
  });

  it("PreToolUse hooks preserve host-specific noop envelopes on pre-import fast exit", () => {
    const cwd = makeTempDir("trellis-hook-fast-");

    const writeGuardClaude = execFileSync(
      PY,
      [path.join(SHARED_HOOKS_DIR, "guard-workflow-write.py")],
      {
        input: JSON.stringify({ cwd, tool_name: "Write", tool_input: { file_path: path.join(cwd, "src/app.ts") } }),
        encoding: "utf-8",
        cwd,
      },
    );
    expect(writeGuardClaude).toBe("");

    const writeGuardAgy = execFileSync(
      PY,
      [path.join(SHARED_HOOKS_DIR, "guard-workflow-write.py")],
      {
        input: JSON.stringify({ cwd, workspacePaths: [cwd], toolCall: { name: "write_file", args: { Path: path.join(cwd, "src/app.ts") } } }),
        encoding: "utf-8",
        cwd,
      },
    );
    expect(JSON.parse(writeGuardAgy)).toEqual({ decision: "ask" });

    const shellCursor = execFileSync(
      PY,
      [path.join(SHARED_HOOKS_DIR, "inject-shell-session-context.py")],
      {
        input: JSON.stringify({ cwd, command: "ls -la" }),
        encoding: "utf-8",
        cwd,
      },
    );
    expect(JSON.parse(shellCursor)).toEqual({ permission: "allow" });

    const shellAgy = execFileSync(
      PY,
      [path.join(SHARED_HOOKS_DIR, "inject-shell-session-context.py")],
      {
        input: JSON.stringify({ cwd, workspacePaths: [cwd], toolCall: { name: "run_command", args: { CommandLine: "ls -la" } } }),
        encoding: "utf-8",
        cwd,
      },
    );
    expect(JSON.parse(shellAgy)).toEqual({ decision: "ask" });

    const subagentNonTrellis = execFileSync(
      PY,
      [path.join(SHARED_HOOKS_DIR, "inject-subagent-context.py")],
      {
        input: JSON.stringify({
          cwd,
          workspacePaths: [cwd],
          toolCall: {
            name: "invoke_subagent",
            args: { TypeName: "browser", Prompt: "check and implement research" },
          },
        }),
        encoding: "utf-8",
        cwd,
      },
    );
    expect(JSON.parse(subagentNonTrellis)).toEqual({ decision: "ask" });
  });

  it("should_defer_global_hook skips common.antigravity import for workspace hooks", () => {
    const cwd = makeTempDir("trellis-hook-defer-");
    const out = execFileSync(
      PY,
      [
        "-c",
        [
          "import json, sys",
          "from pathlib import Path",
          `sys.path.insert(0, ${JSON.stringify(SHARED_HOOKS_DIR)})`,
          "import _hook_runtime as rt",
          `code_root = Path(${JSON.stringify(cwd)})`,
          "res = rt.should_defer_global_hook(code_root, code_root, 'trellis-workflow-state', script_path=code_root / '.agents/hooks/inject-workflow-state.py')",
          "print(json.dumps({'deferred': res, 'imported_antigravity': 'common.antigravity' in sys.modules}))",
        ].join("\n"),
      ],
      { encoding: "utf-8" },
    );
    expect(JSON.parse(out.trim())).toEqual({
      deferred: false,
      imported_antigravity: false,
    });
  });
});
