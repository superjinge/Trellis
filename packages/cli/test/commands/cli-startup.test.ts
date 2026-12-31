/**
 * Integration tests verifying lazy CLI command loading preserves exact
 * CLI surface behavior (--version, --help, lazy channel subtree registration,
 * lazy platforms command, and WorkflowCommandError formatting).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "../../src/constants/version.js";

const CLI_BIN = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../bin/trellis.js",
);

function runCli(cwd: string, args: string[]) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: "utf-8",
  });
}

describe("trellis CLI lazy startup", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cli-startup-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("--version exits 0 and prints VERSION", () => {
    const result = runCli(tmpDir, ["--version"]);

    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(VERSION);
  });

  it("--help exits 0 and lists core commands including channel stub", () => {
    const result = runCli(tmpDir, ["--help"]);

    expect(result.status).toBe(0);
    for (const cmd of [
      "init",
      "update",
      "mem",
      "workflow",
      "platforms",
      "worktree-sync",
      "channel",
    ]) {
      expect(result.stdout).toContain(cmd);
    }
    expect(result.stdout).toContain("Multi-agent collaboration runtime");
  });

  it("channel --help lazily registers full channel subcommands", () => {
    const result = runCli(tmpDir, ["channel", "--help"]);

    expect(result.status).toBe(0);
    for (const sub of ["create", "list", "send", "spawn", "wait"]) {
      expect(result.stdout).toContain(sub);
    }
  });

  it("help channel lazily registers full channel subcommands", () => {
    const result = runCli(tmpDir, ["help", "channel"]);

    expect(result.status).toBe(0);
    for (const sub of ["create", "list", "send", "spawn", "wait"]) {
      expect(result.stdout).toContain(sub);
    }
  });

  it("workflow validate handles WorkflowCommandError cleanly without stack trace", () => {
    const result = runCli(tmpDir, [
      "workflow",
      "validate",
      "nonexistent-workflow-id",
    ]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Error:");
    expect(result.stderr).not.toMatch(/\n\s+at\s+/);
  });

  it("platforms --json works via lazy dynamic import", () => {
    const result = runCli(tmpDir, ["platforms", "--json"]);

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ platforms: [] });
  });
});
