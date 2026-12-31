import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const SCRIPTS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/trellis/scripts",
);
const SHARED_HOOKS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/shared-hooks",
);
const OPENCODE_CTX_PATH = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/opencode/lib/trellis-context.js",
);
const PY = process.platform === "win32" ? "python" : "python3";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initRepo(prefix: string, { withGit = false } = {}): string {
  const dir = makeTempDir(prefix);
  fs.mkdirSync(path.join(dir, ".trellis", "tasks", "archive"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(dir, ".trellis", "config.yaml"),
    "session_auto_commit: false\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, ".trellis", ".developer"),
    "name=alice\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, ".trellis", ".version"),
    "1.0.0\n",
    "utf-8",
  );
  fs.writeFileSync(
    path.join(dir, ".trellis", "workflow.md"),
    [
      "# Workflow",
      "",
      "## Phase Index",
      "",
      "### Phase 1: Work",
      "- 1.1 Do work",
      "",
      "[workflow-state:no_task]",
      "No task active.",
      "[/workflow-state:no_task]",
      "",
      "[workflow-state:task_error]",
      "Task error.",
      "[/workflow-state:task_error]",
      "",
      "[workflow-state:planning]",
      "Planning.",
      "[/workflow-state:planning]",
      "",
      "[workflow-state:in_progress]",
      "In progress.",
      "[/workflow-state:in_progress]",
      "",
      "[workflow-state:planning-inline]",
      "Planning inline.",
      "[/workflow-state:planning-inline]",
      "",
      "[workflow-state:in_progress-inline]",
      "In progress inline.",
      "[/workflow-state:in_progress-inline]",
      "",
      "[trellis-continuation]",
      "Continue.",
      "[/trellis-continuation]",
      "",
      "## Details",
      "",
      "#### 1.1 Do work",
      "Run step.",
      "",
    ].join("\n"),
    "utf-8",
  );
  fs.cpSync(SCRIPTS_DIR, path.join(dir, ".trellis", "scripts"), {
    recursive: true,
  });
  if (withGit) {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: dir,
      stdio: "ignore",
    });
    execFileSync("git", ["config", "user.name", "Test"], {
      cwd: dir,
      stdio: "ignore",
    });
    fs.writeFileSync(path.join(dir, "README.md"), "init\n", "utf-8");
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  }
  return dir;
}

function writeTask(
  repo: string,
  dirName: string,
  overrides: Record<string, unknown> = {},
  subdir = "",
): string {
  const taskDir = subdir
    ? path.join(repo, ".trellis", "tasks", subdir, dirName)
    : path.join(repo, ".trellis", "tasks", dirName);
  fs.mkdirSync(taskDir, { recursive: true });
  const data = {
    id: dirName,
    name: dirName,
    title: dirName,
    description: `Desc ${dirName}`,
    status: "planning",
    assignee: "alice",
    priority: "P2",
    parent: null,
    children: [],
    subtasks: [],
    ...overrides,
  };
  fs.writeFileSync(
    path.join(taskDir, "task.json"),
    JSON.stringify(data, null, 2),
    "utf-8",
  );
  return taskDir;
}

function runPyCode(
  cwd: string,
  code: string,
  extraEnv: Record<string, string> = {},
) {
  return spawnSync(PY, ["-c", code], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...extraEnv },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("SM-04 task lifecycle, session tickets, hooks, and add_session contracts", () => {
  it("cmd_start rejects archived, completed, done, and archived-status tasks", () => {
    const repo = initRepo("sm04-start-");
    writeTask(repo, "12-31-done-task", { status: "done" });
    writeTask(repo, "12-31-completed-task", { status: "completed" });
    writeTask(repo, "12-31-archived-status", { status: "archived" });
    const archivedDir = writeTask(
      repo,
      "12-31-already-archived",
      { status: "in_progress" },
      "archive/2026-12",
    );

    for (const ref of [
      "12-31-done-task",
      "12-31-completed-task",
      "12-31-archived-status",
      archivedDir,
    ]) {
      const res = spawnSync(PY, [".trellis/scripts/task.py", "start", ref], {
        cwd: repo,
        encoding: "utf-8",
        env: { ...process.env, TRELLIS_CONTEXT_ID: "ctx_start_guard" },
      });
      expect(res.status).toBe(1);
    }

    const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
    expect(fs.existsSync(sessionsDir)).toBe(false);
  });

  it("cmd_create --force refuses orphaning active children via children list or reverse parent link", () => {
    const repo = initRepo("sm04-force-");
    const todayPrefix = (() => {
      const d = new Date();
      const mm = String(d.getMonth() + 1).padStart(2, "0");
      const dd = String(d.getDate()).padStart(2, "0");
      return `${mm}-${dd}`;
    })();
    const parentName = `${todayPrefix}-parent`;
    const childName = `${todayPrefix}-child`;

    writeTask(repo, parentName, { children: [childName] });
    writeTask(repo, childName, { parent: null });
    const res1 = spawnSync(
      PY,
      [
        ".trellis/scripts/task.py",
        "create",
        "Overwrite",
        "--description",
        "Should fail",
        "--slug",
        "parent",
        "--force",
        "--no-start",
      ],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(res1.status).toBe(1);
    expect(res1.stderr).toContain(childName);

    writeTask(repo, parentName, { children: [] });
    writeTask(repo, childName, { parent: parentName });
    const res2 = spawnSync(
      PY,
      [
        ".trellis/scripts/task.py",
        "create",
        "Overwrite",
        "--description",
        "Should fail",
        "--slug",
        "parent",
        "--force",
        "--no-start",
      ],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain(childName);
  });

  it("cmd_archive rolls back task.json and child links on move failure and reports cleared sessions", () => {
    const repo = initRepo("sm04-archive-rb-");
    const parentDir = writeTask(repo, "12-31-parent", {
      status: "in_progress",
      children: ["12-31-child"],
    });
    const childDir = writeTask(repo, "12-31-child", {
      status: "planning",
      parent: "12-31-parent",
    });
    const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "ctx_a.json"),
      JSON.stringify({ current_task: ".trellis/tasks/12-31-parent" }),
      "utf-8",
    );

    const out = runPyCode(
      repo,
      [
        "import argparse, sys",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import task_store",
        "task_store.archive_task_complete = lambda *a, **kw: {'error': 'boom'}",
        "rc = task_store.cmd_archive(argparse.Namespace(name='12-31-parent', no_commit=True, skip_branch_validation=True))",
        "assert rc == 1",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    expect(out.stderr).toContain("session pointer(s)");

    const parentJson = JSON.parse(
      fs.readFileSync(path.join(parentDir, "task.json"), "utf-8"),
    ) as { status: string; completedAt: unknown };
    expect(parentJson.status).toBe("in_progress");
    expect(parentJson.completedAt).toBeUndefined();

    const childJson = JSON.parse(
      fs.readFileSync(path.join(childDir, "task.json"), "utf-8"),
    ) as { parent: string | null };
    expect(childJson.parent).toBe("12-31-parent");
  });

  it("cmd_add_subtask, cmd_remove_subtask, and cmd_create --parent roll back parent on child write failure", () => {
    const repo = initRepo("sm04-dag-rb-");
    const parentDir = writeTask(repo, "12-31-p", { children: [] });
    const childDir = writeTask(repo, "12-31-c", { parent: null });

    const addRb = runPyCode(
      repo,
      [
        "import argparse, sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import task_store",
        "orig = task_store.write_json",
        "def fail_child(path, data):",
        "    if Path(path).parent.name == '12-31-c' and data.get('parent') == '12-31-p':",
        "        return False",
        "    return orig(path, data)",
        "task_store.write_json = fail_child",
        "rc = task_store.cmd_add_subtask(argparse.Namespace(parent_dir='12-31-p', child_dir='12-31-c'))",
        "assert rc == 1",
      ].join("\n"),
    );
    expect(addRb.status).toBe(0);
    expect(addRb.stderr).toContain("Rolled back parent task.json");
    expect(
      JSON.parse(fs.readFileSync(path.join(parentDir, "task.json"), "utf-8"))
        .children,
    ).toEqual([]);

    // Link cleanly, then fail child write on remove_subtask
    writeTask(repo, "12-31-p", { children: ["12-31-c"] });
    writeTask(repo, "12-31-c", { parent: "12-31-p" });
    const rmRb = runPyCode(
      repo,
      [
        "import argparse, sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import task_store",
        "orig = task_store.write_json",
        "def fail_child(path, data):",
        "    if Path(path).parent.name == '12-31-c' and data.get('parent') is None:",
        "        return False",
        "    return orig(path, data)",
        "task_store.write_json = fail_child",
        "rc = task_store.cmd_remove_subtask(argparse.Namespace(parent_dir='12-31-p', child_dir='12-31-c'))",
        "assert rc == 1",
      ].join("\n"),
    );
    expect(rmRb.status).toBe(0);
    expect(rmRb.stderr).toContain("Rolled back parent task.json");
    expect(
      JSON.parse(fs.readFileSync(path.join(parentDir, "task.json"), "utf-8"))
        .children,
    ).toEqual(["12-31-c"]);
    expect(
      JSON.parse(fs.readFileSync(path.join(childDir, "task.json"), "utf-8"))
        .parent,
    ).toBe("12-31-p");

    // cmd_create --parent also rolls back parent when child write fails
    writeTask(repo, "12-31-p", { children: [] });
    const createRb = runPyCode(
      repo,
      [
        "import argparse, sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import task_store",
        "orig = task_store.write_json",
        "def fail_child_link(path, data):",
        "    if Path(path).parent.name.endswith('-rb-child') and data.get('parent') == '12-31-p':",
        "        return False",
        "    return orig(path, data)",
        "task_store.write_json = fail_child_link",
        "args = argparse.Namespace(title='RB', description='RB child', slug='rb-child', assignee='alice', priority='P2', parent='12-31-p', package=None, base_branch='main', worktree=None, meta=None, no_start=True, force=False, workflow=None)",
        "rc = task_store.cmd_create(args)",
        "assert rc == 1",
      ].join("\n"),
    );
    expect(createRb.status).toBe(0);
    expect(createRb.stderr).toContain("Rolled back parent task.json");
    expect(
      JSON.parse(fs.readFileSync(path.join(parentDir, "task.json"), "utf-8"))
        .children,
    ).toEqual([]);
  });

  it("session_context excludes completed from MY TASKS and counts archived (not missing) children", () => {
    const repo = initRepo("sm04-ctx-");
    writeTask(repo, "12-31-umbrella", {
      title: "Umbrella",
      status: "planning",
      children: ["12-31-arch", "12-31-active-done", "12-31-typo"],
    });
    writeTask(repo, "12-31-active-done", {
      title: "CompletedActive",
      status: "completed",
      parent: "12-31-umbrella",
    });
    writeTask(
      repo,
      "12-31-arch",
      { title: "ArchivedChild", status: "completed" },
      "archive/2026-12",
    );

    const out = runPyCode(
      repo,
      [
        "import json, sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common.session_context import get_context_text, get_context_record_json",
        "text = get_context_text(Path.cwd())",
        "rec = get_context_record_json(Path.cwd())",
        "print(json.dumps({'text': text, 'rec': rec}))",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    const parsed = JSON.parse(out.stdout) as {
      text: string;
      rec: { myTasks: { dir: string; childrenDone: number }[] };
    };
    const myTasksSection = parsed.text.split("## MY TASKS")[1]?.split("## ")[0] ?? "";
    expect(myTasksSection).toContain("Umbrella");
    expect(myTasksSection).toContain("[2/3 done]");
    expect(myTasksSection).not.toContain("CompletedActive");

    const umbrellaRec = parsed.rec.myTasks.find(
      (t) => t.dir === "12-31-umbrella",
    );
    expect(umbrellaRec?.childrenDone).toBe(2);
  });

  it("shell tickets write atomically, parse start flags, consume on match, and degrade on concurrent conflict", () => {
    const repo = initRepo("sm04-ticket-");
    writeTask(repo, "12-31-foo");
    const hookPath = path.join(
      SHARED_HOOKS_DIR,
      "inject-shell-session-context.py",
    );
    const ticketDir = path.join(repo, ".trellis", ".runtime", "shell-tickets");

    for (const cmd of [
      "python3 .trellis/scripts/task.py start --switch 12-31-foo",
      "python3 .trellis/scripts/task.py start --allow-empty-context --switch 12-31-foo",
      "python3 .trellis/scripts/task.py start -- 12-31-foo",
    ]) {
      fs.rmSync(ticketDir, { recursive: true, force: true });
      const res = spawnSync(PY, [hookPath], {
        cwd: repo,
        encoding: "utf-8",
        input: JSON.stringify({
          cwd: repo,
          session_id: "sess-flags",
          command: cmd,
        }),
      });
      expect(res.status).toBe(0);
      const files = fs.readdirSync(ticketDir);
      expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
      expect(files.filter((f) => f.endsWith(".json")).length).toBe(1);
      const ticket = JSON.parse(
        fs.readFileSync(path.join(ticketDir, files[0]), "utf-8"),
      ) as { subcommands: { name: string; task_ref?: string }[] };
      expect(ticket.subcommands[0]).toEqual({
        name: "start",
        task_ref: "12-31-foo",
      });
    }

    // Consume-on-match sequential + concurrent conflict
    fs.rmSync(ticketDir, { recursive: true, force: true });
    const out = runPyCode(
      repo,
      [
        "import json, sys, time",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import active_task as at",
        "repo = Path.cwd()",
        "tdir = repo / '.trellis' / '.runtime' / 'shell-tickets'",
        "tdir.mkdir(parents=True, exist_ok=True)",
        "now = time.time()",
        "def write_t(name, key):",
        "    (tdir / name).write_text(json.dumps({",
        "        'context_key': key, 'cwd': str(repo),",
        "        'created_at_epoch': now, 'expires_at_epoch': now + 30,",
        "        'subcommands': [{'name': 'start', 'task_ref': '12-31-foo'}],",
        "    }), encoding='utf-8')",
        "sys.argv = ['.trellis/scripts/task.py', 'start', '--switch', '12-31-foo']",
        "write_t('w1.json', 'win_1')",
        "at._reset_consumed_ticket_cache()",
        "k1_first = at._lookup_shell_ticket_context_key()",
        "k1_cached = at._lookup_shell_ticket_context_key()",
        "w1_exists_after = (tdir / 'w1.json').exists()",
        "write_t('w2.json', 'win_2')",
        "at._reset_consumed_ticket_cache()",
        "k2 = at._lookup_shell_ticket_context_key()",
        "write_t('c1.json', 'conc_1')",
        "write_t('c2.json', 'conc_2')",
        "at._reset_consumed_ticket_cache()",
        "kc = at._lookup_shell_ticket_context_key()",
        "both_kept = (tdir / 'c1.json').exists() and (tdir / 'c2.json').exists()",
        "print(json.dumps({'k1_first': k1_first, 'k1_cached': k1_cached, 'w1_exists_after': w1_exists_after, 'k2': k2, 'kc': kc, 'both_kept': both_kept}))",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      k1_first: "win_1",
      k1_cached: "win_1",
      w1_exists_after: false,
      k2: "win_2",
      kc: null,
      both_kept: true,
    });
  });

  it("active_task TTL GC prunes >7d and >24h missing-task sessions while preserving recent stale session", () => {
    const repo = initRepo("sm04-gc-");
    writeTask(repo, "12-31-live");
    const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });

    const out = runPyCode(
      repo,
      [
        "import json, sys, time",
        "from datetime import datetime, timezone, timedelta",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import active_task as at",
        "repo = Path.cwd()",
        "sdir = repo / '.trellis' / '.runtime' / 'sessions'",
        "now = time.time()",
        "def iso(age_s):",
        "    return datetime.fromtimestamp(now - age_s, tz=timezone.utc).replace(microsecond=0).isoformat().replace('+00:00', 'Z')",
        "(sdir / 'old_live.json').write_text(json.dumps({'current_task': '.trellis/tasks/12-31-live', 'last_seen_at': iso(8*86400)}))",
        "(sdir / 'old_missing.json').write_text(json.dumps({'current_task': '.trellis/tasks/gone', 'last_seen_at': iso(25*3600)}))",
        "(sdir / 'recent_missing.json').write_text(json.dumps({'current_task': '.trellis/tasks/gone', 'last_seen_at': iso(60)}))",
        "fb = at._resolve_single_session_fallback(repo)",
        "print(json.dumps({",
        "  'remaining': sorted(p.name for p in sdir.glob('*.json')),",
        "  'fb_task': fb.task_path if fb else None,",
        "  'fb_stale': fb.stale if fb else None,",
        "}))",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      remaining: ["recent_missing.json"],
      fb_task: ".trellis/tasks/gone",
      fb_stale: true,
    });
  });

  it("OpenCode _resolveSingleSessionFallback rejects cross-worktree hijack unless worktree_path matches", async () => {
    const repo = initRepo("sm04-oc-");
    const otherWt = makeTempDir("sm04-oc-wt-");
    writeTask(repo, "12-31-t1");
    const sessionsDir = path.join(repo, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      path.join(sessionsDir, "opencode_s1.json"),
      JSON.stringify({
        current_task: ".trellis/tasks/12-31-t1",
        code_root: repo,
      }),
      "utf-8",
    );

    const mod = (await import(pathToFileURL(OPENCODE_CTX_PATH).href)) as {
      TrellisContext: new (dir: string) => {
        codeRoot: string;
        trellisRoot: string;
        directory: string;
        _resolveSingleSessionFallback: () => { taskPath: string } | null;
      };
    };

    const hijacked = new mod.TrellisContext(repo);
    hijacked.codeRoot = otherWt;
    expect(hijacked._resolveSingleSessionFallback()).toBeNull();

    writeTask(repo, "12-31-t1", { worktree_path: otherWt });
    expect(hijacked._resolveSingleSessionFallback()?.taskPath).toBe(
      ".trellis/tasks/12-31-t1",
    );
  });

  it("AGY inject-workflow-state bypasses dedup for child/skip keyword and tracks workflow-health.json in fingerprint", () => {
    const repo = initRepo("sm04-agy-");
    const hookPath = path.join(SHARED_HOOKS_DIR, "inject-workflow-state.py");
    const out = runPyCode(
      repo,
      [
        "import importlib.util, io, json, sys",
        "from contextlib import redirect_stdout",
        "from pathlib import Path",
        `spec = importlib.util.spec_from_file_location('iws', ${JSON.stringify(hookPath)})`,
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "repo = Path.cwd()",
        "fp1 = mod._compute_antigravity_state_fingerprint(repo)",
        "hp = repo / '.trellis' / '.runtime' / 'workflow-health.json'",
        "hp.parent.mkdir(parents=True, exist_ok=True)",
        "hp.write_text('{\"version\":2,\"entries\":{}}', encoding='utf-8')",
        "fp2 = mod._compute_antigravity_state_fingerprint(repo)",
        "# Pre-seed dedup marker matching current state so fast-exit would trigger if checked first",
        "payload = {'cwd': str(repo), 'workspacePaths': [str(repo)], 'conversationId': 'conv-1', 'lastUserInput': 'no-trellis please'}",
        "turn = mod._antigravity_turn_identity(payload)",
        "mp = mod._antigravity_marker_path(repo, 'conv-1')",
        "mod._write_antigravity_marker(mp, {'breadcrumbHash': 'x', 'lastUserInputHash': turn[2], 'stateFingerprint': fp2, 'userTurnStep': turn[1]})",
        "seen = []",
        "orig_load = mod.load_breadcrumbs",
        "mod.load_breadcrumbs = lambda *a, **kw: (seen.append('loaded'), orig_load(*a, **kw))[1]",
        "sys.stdin = io.StringIO(json.dumps(payload))",
        "buf = io.StringIO()",
        "with redirect_stdout(buf):",
        "    rc_skip = mod.main()",
        "# Child session also exits cleanly before dedup/load_breadcrumbs",
        "payload2 = {'cwd': str(repo), 'workspacePaths': [str(repo)], 'conversationId': 'conv-1', 'lastUserInput': 'work'}",
        "orig_child = mod._rt.is_antigravity_child_session",
        "mod._rt.is_antigravity_child_session = lambda *a, **kw: True",
        "sys.stdin = io.StringIO(json.dumps(payload2))",
        "buf2 = io.StringIO()",
        "with redirect_stdout(buf2):",
        "    rc_child = mod.main()",
        "mod._rt.is_antigravity_child_session = orig_child",
        "print(json.dumps({'fp_changed': fp1 != fp2, 'rc_skip': rc_skip, 'out_skip': buf.getvalue().strip(), 'rc_child': rc_child, 'out_child': buf2.getvalue().strip(), 'loaded': seen}))",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      fp_changed: true,
      rc_skip: 0,
      out_skip: "{}",
      rc_child: 0,
      out_child: "{}",
      loaded: [],
    });
  });

  it("workflow-health.json uses schema v2, invalidates on .version change, and merges sibling entries", () => {
    const repo = initRepo("sm04-wfh-");
    const wfA = path.join(repo, ".trellis", "workflow.md");
    const wfB = path.join(repo, ".trellis", "workflows", "alt.md");
    fs.mkdirSync(path.dirname(wfB), { recursive: true });
    fs.copyFileSync(wfA, wfB);

    const out = runPyCode(
      repo,
      [
        "import json, sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common import workflow_check as wc",
        "repo = Path.cwd()",
        "wf_a = repo / '.trellis' / 'workflow.md'",
        "wf_b = repo / '.trellis' / 'workflows' / 'alt.md'",
        "wc.get_cached_workflow_health(repo, wf_a)",
        "wc.get_cached_workflow_health(repo, wf_b)",
        "cp = repo / '.trellis' / '.runtime' / 'workflow-health.json'",
        "cache1 = json.loads(cp.read_text(encoding='utf-8'))",
        "calls = []",
        "orig = wc.check_workflow_file",
        "wc.check_workflow_file = lambda *a, **kw: (calls.append(a[0].name), orig(*a, **kw))[1]",
        "wc.get_cached_workflow_health(repo, wf_a)",
        "hit_calls = len(calls)",
        "(repo / '.trellis' / '.version').write_text('2.0.0\\n', encoding='utf-8')",
        "wc.get_cached_workflow_health(repo, wf_a)",
        "miss_calls = len(calls)",
        "cache2 = json.loads(cp.read_text(encoding='utf-8'))",
        "print(json.dumps({",
        "  'version': cache1['version'],",
        "  'entries1': sorted(cache1['entries'].keys()),",
        "  'hit_calls': hit_calls,",
        "  'miss_calls': miss_calls,",
        "  'stored_ver': cache2['entries']['.trellis/workflow.md']['trellis_version'],",
        "}))",
      ].join("\n"),
    );
    expect(out.status).toBe(0);
    expect(JSON.parse(out.stdout.trim())).toEqual({
      version: 2,
      entries1: [".trellis/workflow.md", ".trellis/workflows/alt.md"],
      hit_calls: 0,
      miss_calls: 1,
      stored_ver: "2.0.0",
    });
  });

  it("guard-workflow-write does not bypass fast-path on uppercase .TRELLIS path", () => {
    const repo = initRepo("sm04-gww-");
    const hookPath = path.join(SHARED_HOOKS_DIR, "guard-workflow-write.py");
    const res = spawnSync(PY, [hookPath], {
      cwd: repo,
      encoding: "utf-8",
      input: JSON.stringify({
        cwd: repo,
        tool_name: "Write",
        tool_input: {
          file_path: path.join(repo, ".TRELLIS", "workflow.md"),
          content: "broken",
        },
      }),
    });
    expect(res.status).toBe(0);
    if (process.platform !== "linux") {
      expect(JSON.parse(res.stdout).hookSpecificOutput.permissionDecision).toBe(
        "deny",
      );
    }
  });

  it("add_session advances uncommitted identical payloads, preserves branch hint across preflight failure, and rotates atomically", () => {
    const repo = initRepo("sm04-add-sess-", { withGit: true });
    // Create journal scaffold
    execFileSync(PY, [".trellis/scripts/init_developer.py", "alice"], {
      cwd: repo,
      stdio: "ignore",
    });

    // 1. Repeated --no-commit identical payloads create Session 1 and Session 2
    const r1 = spawnSync(
      PY,
      [".trellis/scripts/add_session.py", "--title", "Same", "--summary", "Dup", "--no-commit"],
      { cwd: repo, encoding: "utf-8" },
    );
    const r2 = spawnSync(
      PY,
      [".trellis/scripts/add_session.py", "--title", "Same", "--summary", "Dup", "--no-commit"],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(r1.status).toBe(0);
    expect(r2.status).toBe(0);
    const j1 = fs.readFileSync(
      path.join(repo, ".trellis", "workspace", "alice", "journal-1.md"),
      "utf-8",
    );
    expect(j1).toContain("## Session 1: Same");
    expect(j1).toContain("## Session 2: Same");

    // 1b. session_auto_commit: false repeated identical payloads also create a new session
    const r3 = spawnSync(
      PY,
      [".trellis/scripts/add_session.py", "--title", "Same", "--summary", "Dup"],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(r3.status).toBe(0);
    const j1b = fs.readFileSync(
      path.join(repo, ".trellis", "workspace", "alice", "journal-1.md"),
      "utf-8",
    );
    expect(j1b).toContain("## Session 3: Same");

    // 1c. session_auto_commit: true failed commit retry at STATE_INDEX_RECORDED still resumes
    fs.writeFileSync(
      path.join(repo, ".trellis", "config.yaml"),
      "session_auto_commit: true\n",
      "utf-8",
    );
    const resumeOut = runPyCode(
      repo,
      [
        "import io, json, sys",
        "from contextlib import redirect_stdout",
        "sys.path.insert(0, '.trellis/scripts')",
        "import add_session",
        "orig = add_session._auto_commit_workspace",
        "add_session._auto_commit_workspace = lambda *a, **kw: add_session.COMMIT_FAILED",
        "with redirect_stdout(io.StringIO()):",
        "    rc1 = add_session.add_session('RetryMe', summary='s', auto_commit=True)",
        "add_session._auto_commit_workspace = orig",
        "with redirect_stdout(io.StringIO()):",
        "    rc2 = add_session.add_session('RetryMe', summary='s', auto_commit=True)",
        "print(json.dumps({'rc1': rc1, 'rc2': rc2}))",
      ].join("\n"),
    );
    expect(resumeOut.status).toBe(0);
    expect(JSON.parse(resumeOut.stdout.trim())).toEqual({ rc1: 1, rc2: 0 });
    const j1c = fs.readFileSync(
      path.join(repo, ".trellis", "workspace", "alice", "journal-1.md"),
      "utf-8",
    );
    expect(j1c.match(/## Session \d+: RetryMe/g)?.length).toBe(1);
    fs.writeFileSync(
      path.join(repo, ".trellis", "config.yaml"),
      "session_auto_commit: false\n",
      "utf-8",
    );

    // 2. Branch hint survives preflight failure and is consumed after success
    execFileSync("git", ["branch", "feat/hinted"], { cwd: repo });
    const hintSetup = runPyCode(
      repo,
      [
        "import sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "from common.active_task import record_archived_worktree_branch_hint",
        "record_archived_worktree_branch_hint(Path.cwd(), task_name='t', branch='feat/hinted', worktree_path='/tmp/wt')",
      ].join("\n"),
    );
    expect(hintSetup.status).toBe(0);

    const failPreflight = spawnSync(
      PY,
      [
        ".trellis/scripts/add_session.py",
        "--title",
        "Hinted",
        "--commit",
        "deadbeefdeadbeef",
        "--no-commit",
      ],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(failPreflight.status).toBe(1);

    const okAfter = spawnSync(
      PY,
      [
        ".trellis/scripts/add_session.py",
        "--title",
        "Hinted",
        "--summary",
        "ok",
        "--no-commit",
      ],
      { cwd: repo, encoding: "utf-8" },
    );
    expect(okAfter.status).toBe(0);
    const jAfter = fs.readFileSync(
      path.join(repo, ".trellis", "workspace", "alice", "journal-1.md"),
      "utf-8",
    );
    expect(jAfter).toContain("`feat/hinted`");
    const hintsDir = path.join(
      repo,
      ".trellis",
      ".runtime",
      "archived-branch-hints",
    );
    expect(fs.readdirSync(hintsDir).filter((f) => f.endsWith(".json"))).toEqual(
      [],
    );

    // 3. Rotation write failure creates no orphan empty journal-2.md
    fs.writeFileSync(
      path.join(repo, ".trellis", "config.yaml"),
      "session_auto_commit: false\nmax_journal_lines: 5\n",
      "utf-8",
    );
    const rotFail = runPyCode(
      repo,
      [
        "import sys",
        "from pathlib import Path",
        "sys.path.insert(0, '.trellis/scripts')",
        "import add_session",
        "orig = add_session.write_text_atomic",
        "def fail_j2(p, content):",
        "    if Path(p).name == 'journal-2.md':",
        "        return False",
        "    return orig(p, content)",
        "add_session.write_text_atomic = fail_j2",
        "rc = add_session.add_session('RotateFail', summary='x', auto_commit=False)",
        "assert rc == 1",
      ].join("\n"),
    );
    expect(rotFail.status).toBe(0);
    expect(
      fs.existsSync(
        path.join(repo, ".trellis", "workspace", "alice", "journal-2.md"),
      ),
    ).toBe(false);
  });
});
