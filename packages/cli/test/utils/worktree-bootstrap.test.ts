import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configurePlatform } from "../../src/configurators/index.js";
import { init } from "../../src/commands/init.js";
import { uninstall } from "../../src/commands/uninstall.js";
import { update } from "../../src/commands/update.js";
import { worktreeSync } from "../../src/commands/worktree-sync.js";
import {
  WORKTREE_BOOTSTRAP_END,
  WORKTREE_BOOTSTRAP_START,
  installWorktreeBootstrapHook,
  removeWorktreeBootstrapHook,
  syncLinkedWorktreeCustomizations,
} from "../../src/utils/worktree-bootstrap.js";

const PYTHON_CMD = process.platform === "win32" ? "python" : "python3";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function snapshotTree(rootDir: string): Map<string, string> {
  const snap = new Map<string, string>();
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      const lst = fs.lstatSync(full);
      if (lst.isSymbolicLink()) {
        snap.set(rel, `symlink:${fs.readlinkSync(full)}`);
      } else if (lst.isDirectory()) {
        snap.set(rel, "dir");
        walk(full);
      } else if (lst.isFile()) {
        snap.set(rel, `file:${fs.readFileSync(full, "utf-8")}`);
      }
    }
  };
  walk(rootDir);
  return snap;
}

describe("worktree-bootstrap deep module & worktree-sync", () => {
  let sandboxDir: string;

  beforeEach(() => {
    sandboxDir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wt-bootstrap-")),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  });

  function createFixtureRepo(mainDir: string): void {
    fs.mkdirSync(mainDir, { recursive: true });
    git(mainDir, ["init", "-q", "-b", "main"]);
    git(mainDir, ["config", "user.email", "test@example.com"]);
    git(mainDir, ["config", "user.name", "Tester"]);

    // Trailing-slash and glob gitignore rules covering all 3 tiers
    fs.writeFileSync(
      path.join(mainDir, ".gitignore"),
      [
        ".trellis/",
        ".agents/",
        ".claude/hooks/",
        ".claude/settings.json",
        ".claude/skills/trellis-*",
        ".claude/worktrees/",
        "",
      ].join("\n"),
      "utf-8",
    );

    // Tier 1: fully-gitignored .trellis/ and .agents/
    fs.mkdirSync(path.join(mainDir, ".trellis"), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, ".trellis", "workflow.md"),
      "# Workflow\n",
      "utf-8",
    );
    fs.mkdirSync(path.join(mainDir, ".agents", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, ".agents", "hooks.json"),
      "{}\n",
      "utf-8",
    );

    // Tier 2 & Tier 3: partially-tracked .claude/
    fs.mkdirSync(path.join(mainDir, ".claude", "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "rules", "r.md"),
      "# Team Rule\n",
      "utf-8",
    );
    fs.mkdirSync(path.join(mainDir, ".claude", "hooks"), { recursive: true });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "hooks", "session-start.py"),
      "# hook\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(mainDir, ".claude", "settings.json"),
      '{"hooks":{}}\n',
      "utf-8",
    );
    fs.mkdirSync(path.join(mainDir, ".claude", "skills", "team-custom"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "skills", "team-custom", "SKILL.md"),
      "# Tracked Team Skill\n",
      "utf-8",
    );
    fs.mkdirSync(path.join(mainDir, ".claude", "skills", "trellis-start"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "skills", "trellis-start", "SKILL.md"),
      "# Gitignored Trellis Skill\n",
      "utf-8",
    );
    // Forbidden subpath: .claude/worktrees/ must NEVER be symlinked
    fs.mkdirSync(path.join(mainDir, ".claude", "worktrees", "dummy"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "worktrees", "dummy", "note.txt"),
      "do not symlink\n",
      "utf-8",
    );

    git(mainDir, [
      "add",
      ".gitignore",
      ".claude/rules/r.md",
      ".claude/skills/team-custom/SKILL.md",
    ]);
    git(mainDir, ["commit", "-q", "-m", "initial fixture"]);
  }

  it("#1 returns clean no-op results on non-git directories and bare repositories", () => {
    const nonGitDir = path.join(sandboxDir, "non-git");
    fs.mkdirSync(nonGitDir, { recursive: true });

    expect(installWorktreeBootstrapHook(nonGitDir)).toEqual({
      installed: false,
      hookPath: null,
    });
    expect(removeWorktreeBootstrapHook(nonGitDir)).toEqual({
      removed: false,
      hookPath: null,
    });
    expect(syncLinkedWorktreeCustomizations(nonGitDir)).toEqual({
      mainWorktree: null,
      syncedWorktrees: [],
      createdSymlinks: [],
    });

    // Bare repo nested inside an outer checkout must not leak outer checkout
    const srcRepo = path.join(sandboxDir, "src-repo");
    createFixtureRepo(srcRepo);
    const outerRepo = path.join(sandboxDir, "outer-repo");
    createFixtureRepo(outerRepo);
    const nestedBare = path.join(outerRepo, "nested.git");
    const bareWt = path.join(sandboxDir, "bare-wt");
    git(sandboxDir, ["clone", "-q", "--bare", srcRepo, nestedBare]);
    git(nestedBare, ["worktree", "add", "-q", bareWt, "-b", "bare-branch"]);

    expect(syncLinkedWorktreeCustomizations(bareWt)).toEqual({
      mainWorktree: null,
      syncedWorktrees: [],
      createdSymlinks: [],
    });
    expect(fs.existsSync(path.join(bareWt, ".trellis"))).toBe(false);
  });

  it("#2 preserves user post-checkout lines before and after managed block across install/re-install/remove, and unlinks pure managed hook", () => {
    const mainDir = path.join(sandboxDir, "main");
    createFixtureRepo(mainDir);

    // 1. Fresh install + remove unlinks post-checkout completely
    const firstInstall = installWorktreeBootstrapHook(mainDir);
    expect(firstInstall.installed).toBe(true);
    const hookPath = firstInstall.hookPath ?? "";
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(fs.readFileSync(hookPath, "utf-8")).toContain("#!/bin/sh\n");
    expect(fs.readFileSync(hookPath, "utf-8")).toContain(
      WORKTREE_BOOTSTRAP_START,
    );
    if (process.platform !== "win32") {
      expect(fs.statSync(hookPath).mode & 0o111).not.toBe(0);
    }

    const firstRemove = removeWorktreeBootstrapHook(mainDir);
    expect(firstRemove).toEqual({ removed: true, hookPath });
    expect(fs.existsSync(hookPath)).toBe(false);

    // 2. Unmanaged user post-checkout with only shebang/comment is NOT deleted by remove
    fs.writeFileSync(hookPath, "#!/bin/sh\n", { mode: 0o755 });
    expect(removeWorktreeBootstrapHook(mainDir)).toEqual({
      removed: false,
      hookPath,
    });
    expect(fs.existsSync(hookPath)).toBe(true);

    // 3. User lines before + after survive install, re-install, and remove
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\necho "user-before" >/dev/null\n',
      { mode: 0o755 },
    );
    installWorktreeBootstrapHook(mainDir);
    fs.appendFileSync(hookPath, '\necho "user-after" >/dev/null\n', "utf-8");

    // Re-install replaces block in place without duplicating markers
    installWorktreeBootstrapHook(mainDir);
    const merged = fs.readFileSync(hookPath, "utf-8");
    expect(merged.split(WORKTREE_BOOTSTRAP_START).length - 1).toBe(1);
    expect(merged.split(WORKTREE_BOOTSTRAP_END).length - 1).toBe(1);
    expect(merged).toContain('echo "user-before" >/dev/null');
    expect(merged).toContain('echo "user-after" >/dev/null');

    const secondRemove = removeWorktreeBootstrapHook(mainDir);
    expect(secondRemove).toEqual({ removed: true, hookPath });
    expect(fs.existsSync(hookPath)).toBe(true);
    const remaining = fs.readFileSync(hookPath, "utf-8");
    expect(remaining).not.toContain(WORKTREE_BOOTSTRAP_START);
    expect(remaining).toContain('echo "user-before" >/dev/null');
    expect(remaining).toContain('echo "user-after" >/dev/null');
    if (process.platform !== "win32") {
      expect(fs.statSync(hookPath).mode & 0o111).not.toBe(0);
    }
  });

  it("#3 --dry-run mutates zero files on disk while previewing symlinks", () => {
    const mainDir = path.join(sandboxDir, "main");
    const wtDir = path.join(sandboxDir, "wt-dry");
    createFixtureRepo(mainDir);
    git(mainDir, ["worktree", "add", "-q", wtDir, "-b", "feat/dry"]);

    const beforeMain = snapshotTree(mainDir);
    const beforeWt = snapshotTree(wtDir);

    const hookPreview = installWorktreeBootstrapHook(mainDir, { dryRun: true });
    expect(hookPreview.installed).toBe(true);

    const syncPreview = syncLinkedWorktreeCustomizations(mainDir, {
      dryRun: true,
    });
    expect(syncPreview.syncedWorktrees).toEqual([wtDir]);
    expect(syncPreview.createdSymlinks.length).toBe(5);

    vi.spyOn(process, "cwd").mockReturnValue(mainDir);
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    vi.spyOn(console, "log").mockImplementation(() => {});
    worktreeSync(undefined, { dryRun: true });

    expect(snapshotTree(mainDir)).toEqual(beforeMain);
    expect(snapshotTree(wtDir)).toEqual(beforeWt);
  });

  it("#4 syncs 3-tier customizations into existing linked worktrees, keeps git status clean, and skips ephemeral appData worktrees unless targeted", () => {
    const mainDir = path.join(sandboxDir, "main");
    const wtDir = path.join(sandboxDir, "wt-existing");
    const ephemeralWt = path.join(
      sandboxDir,
      ".gemini",
      "antigravity",
      "worktrees",
      "ephemeral-share",
    );
    createFixtureRepo(mainDir);

    git(mainDir, ["worktree", "add", "-q", wtDir, "-b", "feat/existing"]);
    fs.mkdirSync(path.dirname(ephemeralWt), { recursive: true });
    git(mainDir, ["worktree", "add", "-q", ephemeralWt, "-b", "feat/ephemeral"]);

    const res = syncLinkedWorktreeCustomizations(mainDir);
    expect(res.mainWorktree).toBe(mainDir);
    expect(res.syncedWorktrees).toEqual([wtDir]);

    // Tier 1: .trellis and .agents are top-level symlinks
    expect(fs.lstatSync(path.join(wtDir, ".trellis")).isSymbolicLink()).toBe(
      true,
    );
    expect(fs.realpathSync(path.join(wtDir, ".trellis"))).toBe(
      path.join(mainDir, ".trellis"),
    );
    expect(fs.lstatSync(path.join(wtDir, ".agents")).isSymbolicLink()).toBe(
      true,
    );

    // Tier 2: .claude is a real directory; .claude/hooks and .claude/settings.json are symlinks; .claude/worktrees is NOT synced
    expect(fs.lstatSync(path.join(wtDir, ".claude")).isSymbolicLink()).toBe(
      false,
    );
    expect(
      fs.lstatSync(path.join(wtDir, ".claude", "hooks")).isSymbolicLink(),
    ).toBe(true);
    expect(
      fs
        .lstatSync(path.join(wtDir, ".claude", "settings.json"))
        .isSymbolicLink(),
    ).toBe(true);
    expect(fs.existsSync(path.join(wtDir, ".claude", "worktrees"))).toBe(false);

    // Tier 3: .claude/skills keeps tracked team-custom skill and symlinks gitignored trellis-start
    expect(
      fs.lstatSync(path.join(wtDir, ".claude", "skills")).isSymbolicLink(),
    ).toBe(false);
    expect(
      fs
        .lstatSync(path.join(wtDir, ".claude", "skills", "team-custom"))
        .isSymbolicLink(),
    ).toBe(false);
    expect(
      fs
        .lstatSync(path.join(wtDir, ".claude", "skills", "trellis-start"))
        .isSymbolicLink(),
    ).toBe(true);

    // Both main and linked worktree have completely clean git status
    expect(git(wtDir, ["status", "--porcelain"])).toBe("");
    expect(git(mainDir, ["status", "--porcelain"])).toBe("");

    // Idempotent second run creates 0 symlinks
    const secondRes = syncLinkedWorktreeCustomizations(mainDir);
    expect(secondRes.createdSymlinks).toEqual([]);

    // Ephemeral appData worktree was untouched by default, but syncs when explicitly targeted
    expect(fs.existsSync(path.join(ephemeralWt, ".trellis"))).toBe(false);
    const targeted = syncLinkedWorktreeCustomizations(mainDir, {
      targetWorktree: ephemeralWt,
    });
    expect(targeted.syncedWorktrees).toEqual([fs.realpathSync(ephemeralWt)]);
    expect(
      fs.lstatSync(path.join(ephemeralWt, ".trellis")).isSymbolicLink(),
    ).toBe(true);

    // Rejects targeting mainRoot or an arbitrary non-worktree directory
    const unrelatedDir = path.join(sandboxDir, "unrelated");
    fs.mkdirSync(unrelatedDir, { recursive: true });
    expect(() =>
      syncLinkedWorktreeCustomizations(mainDir, { targetWorktree: mainDir }),
    ).toThrow(/main working tree/);
    expect(() =>
      syncLinkedWorktreeCustomizations(mainDir, {
        targetWorktree: unrelatedDir,
      }),
    ).toThrow(/not a linked git worktree/);
  });

  it("#5 post-checkout hook auto-populates newly added git worktree while running user hook lines and ignoring normal branch switches", () => {
    const mainDir = path.join(sandboxDir, "main");
    const wtAuto = path.join(sandboxDir, "wt-auto");
    const markerLog = path.join(sandboxDir, "hook-order.log");
    createFixtureRepo(mainDir);

    const hookPath = path.join(mainDir, ".git", "hooks", "post-checkout");
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(
      hookPath,
      `#!/bin/sh\nprintf 'before:%s\\n' "$3" >> "${markerLog}"\n`,
      { mode: 0o755 },
    );

    installWorktreeBootstrapHook(mainDir);
    fs.appendFileSync(
      hookPath,
      `printf 'after:%s\\n' "$3" >> "${markerLog}"\n`,
      "utf-8",
    );

    git(mainDir, ["worktree", "add", "-q", wtAuto, "-b", "feat/auto"]);

    expect(fs.lstatSync(path.join(wtAuto, ".trellis")).isSymbolicLink()).toBe(
      true,
    );
    expect(fs.lstatSync(path.join(wtAuto, ".agents")).isSymbolicLink()).toBe(
      true,
    );
    expect(
      fs.lstatSync(path.join(wtAuto, ".claude", "hooks")).isSymbolicLink(),
    ).toBe(true);
    expect(
      fs
        .lstatSync(path.join(wtAuto, ".claude", "settings.json"))
        .isSymbolicLink(),
    ).toBe(true);
    expect(
      fs
        .lstatSync(path.join(wtAuto, ".claude", "skills", "trellis-start"))
        .isSymbolicLink(),
    ).toBe(true);
    expect(fs.existsSync(path.join(wtAuto, ".claude", "worktrees"))).toBe(
      false,
    );
    expect(git(wtAuto, ["status", "--porcelain"])).toBe("");
    expect(fs.readFileSync(markerLog, "utf-8")).toBe("before:1\nafter:1\n");

    // Normal branch switch (non-zero previous_head) must NOT re-trigger bootstrap
    fs.unlinkSync(path.join(wtAuto, ".agents"));
    git(wtAuto, ["checkout", "-q", "-b", "feat/second-hop"]);
    expect(fs.existsSync(path.join(wtAuto, ".agents"))).toBe(false);
  });

  it("#6 supports Dual-Root Python session-start.py and task.py in linked worktrees (without symlinks, with symlinks, and nested .claude/worktrees/<wt>)", async () => {
    const mainDir = path.join(sandboxDir, "main-dual");
    createFixtureRepo(mainDir);
    await configurePlatform("antigravity", mainDir);

    const repoRoot = path.resolve(__dirname, "../../../..");
    fs.cpSync(
      path.join(repoRoot, "packages/cli/src/templates/trellis"),
      path.join(mainDir, ".trellis"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(mainDir, ".trellis", ".developer"),
      "name=tester\n",
      "utf-8",
    );

    const wtNoLinks = path.join(sandboxDir, "wt-no-links");
    const wtWithLinks = path.join(sandboxDir, "wt-with-links");
    const wtNestedClaude = path.join(
      mainDir,
      ".claude",
      "worktrees",
      "nested-wt",
    );

    git(mainDir, ["worktree", "add", "-q", wtNoLinks, "-b", "feat/no-links"]);
    git(mainDir, [
      "worktree",
      "add",
      "-q",
      wtWithLinks,
      "-b",
      "feat/with-links",
    ]);
    git(mainDir, [
      "worktree",
      "add",
      "-q",
      wtNestedClaude,
      "-b",
      "feat/nested-claude",
    ]);

    syncLinkedWorktreeCustomizations(mainDir, { targetWorktree: wtWithLinks });
    expect(fs.existsSync(path.join(wtNoLinks, ".trellis"))).toBe(false);
    expect(fs.existsSync(path.join(wtNestedClaude, ".trellis"))).toBe(false);
    expect(
      fs.lstatSync(path.join(wtWithLinks, ".trellis")).isSymbolicLink(),
    ).toBe(true);

    const mainSessionStart = path.join(
      mainDir,
      ".agents",
      "hooks",
      "session-start.py",
    );
    const mainTaskPy = path.join(mainDir, ".trellis", "scripts", "task.py");

    // (A) Linked worktree WITHOUT symlinks (Dual-Root fallback)
    const ssNoLinksRaw = execFileSync(PYTHON_CMD, [mainSessionStart], {
      cwd: wtNoLinks,
      input: JSON.stringify({
        conversationId: "conv-no-links",
        workspacePaths: [wtNoLinks],
        cwd: wtNoLinks,
        hookEventName: "SessionStart",
      }),
      encoding: "utf-8",
    });
    const ssNoLinks = JSON.parse(ssNoLinksRaw) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    const ssNoLinksMsg =
      ssNoLinks.injectSteps[0]?.systemMessage.systemMessage ?? "";
    expect(ssNoLinksMsg).toContain("feat/no-links");
    expect(ssNoLinksMsg).toContain(`${mainDir}/.trellis`);
    expect(fs.existsSync(path.join(wtNoLinks, ".trellis"))).toBe(false);

    const envNoLinks = {
      ...process.env,
      TRELLIS_CONTEXT_ID: "antigravity_conv-no-links",
    };
    const createdNoLinksOut = execFileSync(
      PYTHON_CMD,
      [
        mainTaskPy,
        "create",
        "No links task",
        "--slug",
        "no-links-task",
        "--description",
        "Dual-root without symlinks",
      ],
      { cwd: wtNoLinks, env: envNoLinks, encoding: "utf-8" },
    );
    const taskRelNoLinks = createdNoLinksOut.trim().split("\n").pop() ?? "";
    expect(fs.existsSync(path.join(mainDir, taskRelNoLinks, "task.json"))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(wtNoLinks, ".trellis"))).toBe(false);

    fs.writeFileSync(
      path.join(mainDir, taskRelNoLinks, "implement.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
    );
    fs.writeFileSync(
      path.join(mainDir, taskRelNoLinks, "check.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
    );
    execFileSync(PYTHON_CMD, [mainTaskPy, "start", taskRelNoLinks], {
      cwd: wtNoLinks,
      env: envNoLinks,
      encoding: "utf-8",
    });

    const noLinksTaskJson = JSON.parse(
      fs.readFileSync(path.join(mainDir, taskRelNoLinks, "task.json"), "utf-8"),
    ) as { branch: string | null; worktree_path: string | null };
    expect(noLinksTaskJson.worktree_path).toBe(wtNoLinks);
    expect(noLinksTaskJson.branch).toBe("feat/no-links");

    // (B) Linked worktree WITH symlinks
    const linkedSessionStart = path.join(
      wtWithLinks,
      ".agents",
      "hooks",
      "session-start.py",
    );
    const ssWithLinksRaw = execFileSync(PYTHON_CMD, [linkedSessionStart], {
      cwd: wtWithLinks,
      input: JSON.stringify({
        conversationId: "conv-with-links",
        workspacePaths: [wtWithLinks],
        cwd: wtWithLinks,
        hookEventName: "SessionStart",
      }),
      encoding: "utf-8",
    });
    const ssWithLinks = JSON.parse(ssWithLinksRaw) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(
      ssWithLinks.injectSteps[0]?.systemMessage.systemMessage ?? "",
    ).toContain("feat/with-links");

    const envWithLinks = {
      ...process.env,
      TRELLIS_CONTEXT_ID: "antigravity_conv-with-links",
    };
    const createdWithLinksOut = execFileSync(
      PYTHON_CMD,
      [
        "./.trellis/scripts/task.py",
        "create",
        "With links task",
        "--slug",
        "with-links-task",
        "--description",
        "Dual-root with symlinks",
      ],
      { cwd: wtWithLinks, env: envWithLinks, encoding: "utf-8" },
    );
    const taskRelWithLinks =
      createdWithLinksOut.trim().split("\n").pop() ?? "";
    fs.writeFileSync(
      path.join(mainDir, taskRelWithLinks, "implement.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
    );
    fs.writeFileSync(
      path.join(mainDir, taskRelWithLinks, "check.jsonl"),
      JSON.stringify({ file: ".trellis/workflow.md", reason: "wf" }) + "\n",
    );
    execFileSync(
      PYTHON_CMD,
      ["./.trellis/scripts/task.py", "start", taskRelWithLinks],
      { cwd: wtWithLinks, env: envWithLinks, encoding: "utf-8" },
    );

    const withLinksTaskJson = JSON.parse(
      fs.readFileSync(
        path.join(mainDir, taskRelWithLinks, "task.json"),
        "utf-8",
      ),
    ) as { branch: string | null; worktree_path: string | null };
    expect(withLinksTaskJson.worktree_path).toBe(wtWithLinks);
    expect(withLinksTaskJson.branch).toBe("feat/with-links");
    expect(git(wtWithLinks, ["status", "--porcelain"])).toBe("");

    // (C) Nested <mainDir>/.claude/worktrees/nested-wt preserves nested code_root (does NOT ascend prematurely to mainDir)
    const ssNestedRaw = execFileSync(PYTHON_CMD, [mainSessionStart], {
      cwd: wtNestedClaude,
      input: JSON.stringify({
        conversationId: "conv-nested-claude",
        workspacePaths: [wtNestedClaude],
        cwd: wtNestedClaude,
        hookEventName: "SessionStart",
      }),
      encoding: "utf-8",
    });
    const ssNested = JSON.parse(ssNestedRaw) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(
      ssNested.injectSteps[0]?.systemMessage.systemMessage ?? "",
    ).toContain("feat/nested-claude");

    const envNested = {
      ...process.env,
      TRELLIS_CONTEXT_ID: "antigravity_conv-nested-claude",
    };
    const createdNestedOut = execFileSync(
      PYTHON_CMD,
      [
        mainTaskPy,
        "create",
        "Nested claude wt task",
        "--slug",
        "nested-claude-task",
        "--description",
        "Nested worktree under .claude/worktrees",
      ],
      { cwd: wtNestedClaude, env: envNested, encoding: "utf-8" },
    );
    const taskRelNested = createdNestedOut.trim().split("\n").pop() ?? "";
    const nestedTaskJson = JSON.parse(
      fs.readFileSync(path.join(mainDir, taskRelNested, "task.json"), "utf-8"),
    ) as { worktree_path: string | null };
    expect(nestedTaskJson.worktree_path).toBe(wtNestedClaude);
  });

  it("#7 integrates post-checkout hook and worktree sync across init(), update(), and uninstall() while honoring --dry-run", async () => {
    const mainDir = path.join(sandboxDir, "main-lifecycle");
    const wtDir = path.join(sandboxDir, "wt-lifecycle");
    fs.mkdirSync(mainDir, { recursive: true });
    git(mainDir, ["init", "-q", "-b", "main"]);
    git(mainDir, ["config", "user.email", "test@example.com"]);
    git(mainDir, ["config", "user.name", "Tester"]);
    fs.writeFileSync(
      path.join(mainDir, ".gitignore"),
      ".trellis/\n.claude/\nAGENTS.md\n.gitattributes\n",
      "utf-8",
    );
    git(mainDir, ["add", ".gitignore"]);
    git(mainDir, ["commit", "-q", "-m", "init"]);
    git(mainDir, ["worktree", "add", "-q", wtDir, "-b", "feat/lifecycle"]);

    vi.spyOn(process, "cwd").mockReturnValue(mainDir);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    const noop = (): void => {};
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "warn").mockImplementation(noop);

    // 1. init() installs post-checkout hook and syncs pre-existing linked worktree
    await init({ yes: true, claude: true, force: true });
    const hookPath = path.join(mainDir, ".git", "hooks", "post-checkout");
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(fs.lstatSync(path.join(wtDir, ".trellis")).isSymbolicLink()).toBe(
      true,
    );
    expect(fs.lstatSync(path.join(wtDir, ".claude")).isSymbolicLink()).toBe(
      true,
    );

    // 2. Remove hook + symlinks manually; update({ dryRun: true }) must NOT recreate them,
    //    while update({ force: true }) restores both hook and symlinks.
    removeWorktreeBootstrapHook(mainDir);
    fs.unlinkSync(path.join(wtDir, ".trellis"));
    fs.unlinkSync(path.join(wtDir, ".claude"));
    expect(fs.existsSync(hookPath)).toBe(false);

    await update({ dryRun: true });
    expect(fs.existsSync(hookPath)).toBe(false);
    expect(fs.existsSync(path.join(wtDir, ".trellis"))).toBe(false);

    await update({ force: true });
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(fs.lstatSync(path.join(wtDir, ".trellis")).isSymbolicLink()).toBe(
      true,
    );

    // 3. uninstall({ dryRun: true }) leaves hook intact; uninstall({ yes: true }) removes it
    await uninstall({ dryRun: true });
    expect(fs.existsSync(hookPath)).toBe(true);

    process.env.TRELLIS_ALLOW_DIRTY_UNINSTALL = "1";
    try {
      await uninstall({ yes: true });
    } finally {
      delete process.env.TRELLIS_ALLOW_DIRTY_UNINSTALL;
    }
    expect(fs.existsSync(hookPath)).toBe(false);
  });

  it("#8 keeps git status clean under negated glob + trailing-slash rules (!.claude/skills/** + .claude/skills/trellis-*/) and self-heals existing symlinks", () => {
    const mainDir = path.join(sandboxDir, "main-negated");
    const wtExisting = path.join(sandboxDir, "wt-negated-existing");
    const wtPostCheckout = path.join(sandboxDir, "wt-negated-hook");

    fs.mkdirSync(mainDir, { recursive: true });
    git(mainDir, ["init", "-q", "-b", "main"]);
    git(mainDir, ["config", "user.email", "test@example.com"]);
    git(mainDir, ["config", "user.name", "Tester"]);

    fs.writeFileSync(
      path.join(mainDir, ".gitignore"),
      [
        ".trellis/",
        ".agents/",
        ".claude/*",
        "!.claude/rules/",
        "!.claude/rules/**",
        "!.claude/skills/",
        "!.claude/skills/**",
        ".claude/skills/trellis-*/",
        "",
      ].join("\n"),
      "utf-8",
    );
    fs.mkdirSync(path.join(mainDir, ".trellis"), { recursive: true });
    fs.writeFileSync(path.join(mainDir, ".trellis", "workflow.md"), "# W\n");
    fs.mkdirSync(path.join(mainDir, ".claude", "rules"), { recursive: true });
    fs.writeFileSync(path.join(mainDir, ".claude", "rules", "r.md"), "# R\n");
    fs.mkdirSync(path.join(mainDir, ".claude", "skills", "team-custom"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(mainDir, ".claude", "skills", "team-custom", "SKILL.md"),
      "# Team\n",
    );
    fs.mkdirSync(
      path.join(mainDir, ".claude", "skills", "trellis-brainstorm", "references"),
      { recursive: true },
    );
    fs.writeFileSync(
      path.join(mainDir, ".claude", "skills", "trellis-brainstorm", "SKILL.md"),
      "# Brainstorm\n",
    );
    fs.writeFileSync(
      path.join(
        mainDir,
        ".claude",
        "skills",
        "trellis-brainstorm",
        "references",
        "ref.md",
      ),
      "# Ref\n",
    );

    git(mainDir, [
      "add",
      ".gitignore",
      ".claude/rules/r.md",
      ".claude/skills/team-custom/SKILL.md",
    ]);
    git(mainDir, ["commit", "-q", "-m", "negated fixture"]);

    // Simulate a pre-existing un-ignored directory symlink in wtExisting
    git(mainDir, ["worktree", "add", "-q", wtExisting, "-b", "feat/neg-exist"]);
    fs.symlinkSync(
      path.join(mainDir, ".claude", "skills", "trellis-brainstorm"),
      path.join(wtExisting, ".claude", "skills", "trellis-brainstorm"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(git(wtExisting, ["status", "--porcelain"])).toContain(
      "?? .claude/skills/trellis-brainstorm",
    );

    // 1. syncLinkedWorktreeCustomizations self-heals wtExisting into real dir + child symlinks -> clean git status
    syncLinkedWorktreeCustomizations(mainDir);
    const healedDir = path.join(
      wtExisting,
      ".claude",
      "skills",
      "trellis-brainstorm",
    );
    expect(fs.lstatSync(healedDir).isDirectory()).toBe(true);
    expect(fs.lstatSync(healedDir).isSymbolicLink()).toBe(false);
    expect(
      fs.lstatSync(path.join(healedDir, "SKILL.md")).isSymbolicLink(),
    ).toBe(true);
    expect(
      fs.lstatSync(path.join(healedDir, "references")).isSymbolicLink(),
    ).toBe(true);
    expect(git(wtExisting, ["status", "--porcelain"])).toBe("");

    // Idempotent second run creates 0 symlinks
    expect(syncLinkedWorktreeCustomizations(mainDir).createdSymlinks).toEqual(
      [],
    );

    // 2. post-checkout hook also produces a 100% clean git status on brand-new worktree
    installWorktreeBootstrapHook(mainDir);
    git(mainDir, [
      "worktree",
      "add",
      "-q",
      wtPostCheckout,
      "-b",
      "feat/neg-hook",
    ]);
    const hookSkillDir = path.join(
      wtPostCheckout,
      ".claude",
      "skills",
      "trellis-brainstorm",
    );
    expect(fs.lstatSync(hookSkillDir).isDirectory()).toBe(true);
    expect(
      fs.lstatSync(path.join(hookSkillDir, "SKILL.md")).isSymbolicLink(),
    ).toBe(true);
    expect(git(wtPostCheckout, ["status", "--porcelain"])).toBe("");
  });
});
