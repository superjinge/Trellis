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
const SCRIPTS_DIR = path.join(REPO_ROOT, ".trellis/scripts");
const PY = process.platform === "win32" ? "python" : "python3";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function initRepo(dir: string, branch = "main"): void {
  fs.mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-q", "-b", branch]);
  runGit(dir, ["config", "user.email", "test@example.com"]);
  runGit(dir, ["config", "user.name", "Test"]);
}

function commitFile(dir: string, relPath: string, content: string, message: string): void {
  const fullPath = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, "utf-8");
  runGit(dir, ["add", relPath]);
  runGit(dir, ["commit", "-q", "-m", message]);
}

function runPythonJson<T>(script: string, cwd?: string): T {
  const out = execFileSync(PY, ["-c", script], {
    cwd,
    encoding: "utf-8",
  });
  return JSON.parse(out.trim()) as T;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("session context git & version fast path (Contract C-05)", () => {
  it("collect_git_status_and_branch handles clean, dirty, detached, unborn, and non-Git directories", () => {
    const cleanDir = makeTempDir("trellis-ctx-clean-");
    initRepo(cleanDir, "main");
    commitFile(cleanDir, "README.md", "hello\n", "init clean");

    const dirtyDir = makeTempDir("trellis-ctx-dirty-");
    initRepo(dirtyDir, "feat/sample");
    commitFile(dirtyDir, "tracked.txt", "v1\n", "init dirty");
    fs.writeFileSync(path.join(dirtyDir, "tracked.txt"), "v2\n", "utf-8");
    fs.writeFileSync(path.join(dirtyDir, "staged.txt"), "new\n", "utf-8");
    runGit(dirtyDir, ["add", "staged.txt"]);
    fs.writeFileSync(path.join(dirtyDir, "untracked.txt"), "tmp\n", "utf-8");

    const detachedDir = makeTempDir("trellis-ctx-detached-");
    initRepo(detachedDir, "main");
    commitFile(detachedDir, "a.txt", "one\n", "first");
    runGit(detachedDir, ["checkout", "-q", "--detach"]);

    const unbornDir = makeTempDir("trellis-ctx-unborn-");
    initRepo(unbornDir, "main");

    const unbornStagedDir = makeTempDir("trellis-ctx-unborn-staged-");
    initRepo(unbornStagedDir, "develop");
    fs.writeFileSync(path.join(unbornStagedDir, "first.txt"), "hi\n", "utf-8");
    runGit(unbornStagedDir, ["add", "first.txt"]);

    const nonGitDir = makeTempDir("trellis-ctx-nongit-");

    interface StatusCaseResult {
      status: [boolean, string, string[]];
      rootInfo: {
        isRepo: boolean;
        branch: string;
        isClean: boolean;
        uncommittedChanges: number;
        statusShort?: string[];
        recentCommits: { hash: string; message: string }[];
      };
    }

    const results = runPythonJson<Record<string, StatusCaseResult>>(
      [
        "import json, sys",
        "from pathlib import Path",
        `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
        "from common import git as g, session_context as sc",
        `dirs = ${JSON.stringify({
          clean: cleanDir,
          dirty: dirtyDir,
          detached: detachedDir,
          unborn: unbornDir,
          unbornStaged: unbornStagedDir,
          nonGit: nonGitDir,
        })}`,
        "out = {}",
        "for name, d in dirs.items():",
        "    p = Path(d)",
        "    is_repo, branch, lines = g.collect_git_status_and_branch(p)",
        "    out[name] = {",
        "        'status': [is_repo, branch, lines],",
        "        'rootInfo': sc._collect_root_git_info(p),",
        "    }",
        "print(json.dumps(out))",
      ].join("\n"),
    );

    expect(results.clean.status).toEqual([true, "main", []]);
    expect(results.clean.rootInfo.isRepo).toBe(true);
    expect(results.clean.rootInfo.branch).toBe("main");
    expect(results.clean.rootInfo.isClean).toBe(true);
    expect(results.clean.rootInfo.recentCommits[0]?.message).toBe("init clean");

    expect(results.dirty.status[0]).toBe(true);
    expect(results.dirty.status[1]).toBe("feat/sample");
    expect(results.dirty.status[2]).toContain(" M tracked.txt");
    expect(results.dirty.status[2]).toContain("A  staged.txt");
    expect(results.dirty.status[2]).toContain("?? untracked.txt");
    expect(results.dirty.rootInfo.isClean).toBe(false);
    expect(results.dirty.rootInfo.uncommittedChanges).toBe(3);
    expect(results.dirty.rootInfo.statusShort).toContain(" M tracked.txt");

    expect(results.detached.status).toEqual([true, "", []]);
    expect(results.detached.rootInfo.isRepo).toBe(true);
    expect(results.detached.rootInfo.branch).toBe("unknown");
    expect(results.detached.rootInfo.isClean).toBe(true);

    expect(results.unborn.status).toEqual([true, "main", []]);
    expect(results.unborn.rootInfo.isRepo).toBe(true);
    expect(results.unborn.rootInfo.branch).toBe("main");
    expect(results.unborn.rootInfo.recentCommits).toEqual([]);

    expect(results.unbornStaged.status).toEqual([true, "develop", ["A  first.txt"]]);
    expect(results.unbornStaged.rootInfo.uncommittedChanges).toBe(1);
    expect(results.unbornStaged.rootInfo.recentCommits).toEqual([]);

    expect(results.nonGit.status).toEqual([false, "", []]);
    expect(results.nonGit.rootInfo).toEqual({
      isRepo: false,
      branch: "",
      isClean: false,
      uncommittedChanges: 0,
      recentCommits: [],
    });
  });

  it("_parse_status_branch handles initial commit, unborn, tracking, and detached headers", () => {
    const parsed = runPythonJson<Record<string, string>>(
      [
        "import json, sys",
        `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
        "from common import git as g",
        "headers = {",
        "  'plain': '## main',",
        "  'tracking': '## feat/perf...origin/feat/perf [ahead 5, behind 1]',",
        "  'unborn': '## No commits yet on main',",
        "  'unbornTracking': '## No commits yet on feat/init...origin/feat/init',",
        "  'initial': '## Initial commit on master',",
        "  'detached': '## HEAD (no branch)',",
        "  'empty': '## ',",
        "}",
        "print(json.dumps({k: g._parse_status_branch(v) for k, v in headers.items()}))",
      ].join("\n"),
    );

    expect(parsed).toEqual({
      plain: "main",
      tracking: "feat/perf",
      unborn: "main",
      unbornTracking: "feat/init",
      initial: "master",
      detached: "",
      empty: "",
    });
  });

  it("spawns exactly 2 git calls for root and 2*K git calls across polyrepo packages", () => {
    const rootDir = makeTempDir("trellis-ctx-poly-");
    fs.mkdirSync(path.join(rootDir, ".trellis"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, ".trellis", "config.yaml"),
      [
        "packages:",
        "  alpha:",
        "    path: alpha",
        "    git: true",
        "  beta:",
        "    path: beta",
        "    git: true",
        "  gamma:",
        "    path: gamma",
        "    git: true",
        "",
      ].join("\n"),
      "utf-8",
    );
    initRepo(path.join(rootDir, "alpha"), "main");
    commitFile(path.join(rootDir, "alpha"), "a.txt", "a\n", "alpha init");
    initRepo(path.join(rootDir, "beta"), "dev");
    commitFile(path.join(rootDir, "beta"), "b.txt", "b\n", "beta init");
    initRepo(path.join(rootDir, "gamma"), "main");
    commitFile(path.join(rootDir, "gamma"), "g.txt", "g\n", "gamma init");

    const result = runPythonJson<{
      rootCalls: { args: string[]; timeout: number | null }[];
      pkgCalls: { args: string[]; timeout: number | null }[];
      pkgNames: string[];
    }>(
      [
        "import json, sys, threading",
        "from pathlib import Path",
        `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
        "from common import git as g, session_context as sc",
        "lock = threading.Lock()",
        "calls = []",
        "orig_git = g.run_git",
        "def spy(args, cwd=None, timeout=None):",
        "    with lock:",
        "        calls.append({'args': list(args), 'timeout': timeout})",
        "    return orig_git(args, cwd=cwd, timeout=timeout)",
        "g.run_git = spy",
        "sc.run_git = spy",
        `root_path = Path(${JSON.stringify(rootDir)})`,
        "sc._collect_root_git_info(root_path / 'alpha')",
        "root_calls = list(calls)",
        "calls.clear()",
        "pkgs = sc._collect_package_git_info(root_path, code_root=root_path)",
        "print(json.dumps({",
        "  'rootCalls': root_calls,",
        "  'pkgCalls': calls,",
        "  'pkgNames': [p['name'] for p in pkgs],",
        "}))",
      ].join("\n"),
    );

    expect(result.rootCalls).toHaveLength(2);
    expect(result.rootCalls.map((c) => c.args[0]).sort()).toEqual(["log", "status"]);
    expect(result.rootCalls.every((c) => c.timeout === 2)).toBe(true);
    expect(result.pkgNames).toEqual(["alpha", "beta", "gamma"]);
    expect(result.pkgCalls).toHaveLength(6);
    expect(result.pkgCalls.filter((c) => c.args[0] === "status")).toHaveLength(3);
    expect(result.pkgCalls.filter((c) => c.args[0] === "log")).toHaveLength(3);
  });

  it("reads installed CLI version from symlinked package.json without spawning Node", () => {
    const sandbox = makeTempDir("trellis-ctx-ver-");
    const pkgDir = path.join(sandbox, "real-pkg");
    const binDir = path.join(pkgDir, "bin");
    const pathBin = path.join(sandbox, "path-bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(pathBin, { recursive: true });

    const entryFile = path.join(binDir, "trellis.js");
    fs.writeFileSync(entryFile, "#!/usr/bin/env node\nconsole.log('fallback');\n", "utf-8");
    fs.chmodSync(entryFile, 0o755);
    fs.writeFileSync(
      path.join(pkgDir, "package.json"),
      JSON.stringify({ name: "@mindfoldhq/trellis", version: "9.9.9-test.1" }),
      "utf-8",
    );
    const symlinkExe = path.join(pathBin, "trellis");
    fs.symlinkSync(entryFile, symlinkExe);

    const otherBin = path.join(sandbox, "other-bin");
    const otherPkg = path.join(sandbox, "other-pkg");
    fs.mkdirSync(path.join(otherPkg, "bin"), { recursive: true });
    fs.mkdirSync(otherBin, { recursive: true });
    const otherEntry = path.join(otherPkg, "bin", "trellis.js");
    fs.writeFileSync(otherEntry, "#!/bin/sh\necho 1.2.3\n", "utf-8");
    fs.chmodSync(otherEntry, 0o755);
    fs.writeFileSync(
      path.join(otherPkg, "package.json"),
      JSON.stringify({ name: "unrelated-package", version: "0.0.1" }),
      "utf-8",
    );
    fs.symlinkSync(otherEntry, path.join(otherBin, "trellis"));

    const corruptBin = path.join(sandbox, "corrupt-bin");
    const corruptPkg = path.join(sandbox, "corrupt-pkg");
    fs.mkdirSync(path.join(corruptPkg, "bin"), { recursive: true });
    fs.mkdirSync(corruptBin, { recursive: true });
    const corruptEntry = path.join(corruptPkg, "bin", "trellis.js");
    fs.writeFileSync(corruptEntry, "#!/bin/sh\necho 1.2.4\n", "utf-8");
    fs.chmodSync(corruptEntry, 0o755);
    fs.writeFileSync(path.join(corruptPkg, "package.json"), "{invalid json", "utf-8");
    fs.symlinkSync(corruptEntry, path.join(corruptBin, "trellis"));

    const probe = (binPath: string): { version: string | null; spawnCount: number } =>
      runPythonJson<{ version: string | null; spawnCount: number }>(
        [
          "import json, os, subprocess, sys, types",
          `sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})`,
          "from common import session_context as sc",
          `os.environ['PATH'] = ${JSON.stringify(binPath)}`,
          "spawns = []",
          "def fake_run(args, **kwargs):",
          "    spawns.append(list(args))",
          "    return types.SimpleNamespace(returncode=0, stdout='fallback-2.0.0\\n', stderr='')",
          "subprocess.run = fake_run",
          "version = sc._fetch_trellis_version_output()",
          "print(json.dumps({'version': version, 'spawnCount': len(spawns)}))",
        ].join("\n"),
      );

    expect(probe(pathBin)).toEqual({ version: "9.9.9-test.1", spawnCount: 0 });
    expect(probe(otherBin)).toEqual({ version: "fallback-2.0.0", spawnCount: 1 });
    expect(probe(corruptBin)).toEqual({ version: "fallback-2.0.0", spawnCount: 1 });
  });
});
