/**
 * Integration tests for deterministic `.trellis/spec/` health checks (`task.py spec-check`)
 * and the non-blocking one-line health hint in `get_context.py`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");
const TEMPLATE_SCRIPTS = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/trellis/scripts",
);

function findPython(): string {
  for (const bin of ["python3", "python"]) {
    try {
      const out = execFileSync(bin, ["--version"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (/Python 3\./.test(out)) return bin;
    } catch {
      // try next
    }
  }
  throw new Error("python3 is required to run script integration tests");
}

const PYTHON = findPython();

function copyScripts(destRoot: string): void {
  const destScripts = path.join(destRoot, ".trellis", "scripts");
  fs.cpSync(TEMPLATE_SCRIPTS, destScripts, {
    recursive: true,
    filter: (src) => !src.includes("__pycache__"),
  });
}

function runPy(
  cwd: string,
  scriptRel: string,
  args: string[] = [],
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(PYTHON, [scriptRel, ...args], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      status: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("task.py spec-check", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-spec-check-"));
    copyScripts(tmpDir);
    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "backend"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tmpDir, ".trellis", "tasks"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, ".trellis", "workspace", "alice"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", ".developer"),
      "name=alice\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "workspace", "alice", "journal-1.md"),
      "# Journal\n",
    );
    fs.mkdirSync(path.join(tmpDir, "src", "api"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "api", "handler.ts"), "export {};\n");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reports healthy when specs are within budget, indexed, linked, and globs match", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "index.md"),
      "# Backend\n- [API](./api.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "api.md"),
      [
        "---",
        "paths:",
        '  - "src/api/**/*.ts"',
        "---",
        "# API Guidelines",
        "Keep handlers pure. Link to [index](./index.md).",
        "```md",
        "[ignored-code-block](./does-not-exist.md)",
        "```",
        "Inline `[ignored-inline](./also-missing.md)` and [web](https://example.com/x.md).",
      ].join("\n"),
    );

    const res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "spec-check",
      "--json",
      "--strict",
    ]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      summary: { totalSpecs: number; totalIssues: number };
    };
    expect(parsed.summary.totalSpecs).toBe(2);
    expect(parsed.summary.totalIssues).toBe(0);

    // Session context stays silent when healthy
    const ctx = runPy(tmpDir, ".trellis/scripts/get_context.py");
    expect(ctx.status).toBe(0);
    expect(ctx.stdout).not.toContain("Spec health:");
  });

  it("detects oversized, soft-oversized, orphans, broken links, dead globs, clutter, and excess backups", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      [
        "context_injection:",
        "  max_file_bytes: 500",
        "spec_injection:",
        "  max_spec_chars: 200",
        "update:",
        "  max_backups: 2",
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "index.md"),
      "# Backend\n- [Big](./big.md)\n- [Medium](./medium.md)\n- [Missing](./missing.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "big.md"),
      `---\npaths:\n  - "nonexistent/**/*.java"\n---\n${"A".repeat(600)}\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "medium.md"),
      `# Medium\n${"B".repeat(250)}\n`,
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "orphan.md"),
      "# Unindexed\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", ".DS_Store"),
      "junk",
    );
    for (const ts of [
      ".backup-2026-07-01T01-00-00",
      ".backup-2026-08-01T01-00-00",
      ".backup-2026-09-01T01-00-00",
    ]) {
      fs.mkdirSync(path.join(tmpDir, ".trellis", ts), { recursive: true });
    }

    const res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "spec-check",
      "--json",
    ]);
    expect(res.status).toBe(0);

    const parsed = JSON.parse(res.stdout) as {
      summary: {
        oversizedCount: number;
        softOversizedCount: number;
        orphanCount: number;
        brokenLinkCount: number;
        deadGlobCount: number;
        dsStoreCount: number;
        backupCount: number;
        excessBackups: number;
      };
      oversized: { path: string }[];
      softOversized: { path: string }[];
      orphans: string[];
      brokenLinks: { source: string; target: string }[];
      deadGlobs: { source: string; pattern: string }[];
    };

    expect(parsed.summary.oversizedCount).toBe(1);
    expect(parsed.oversized[0].path).toBe(".trellis/spec/backend/big.md");
    expect(parsed.summary.softOversizedCount).toBe(1);
    expect(parsed.softOversized[0].path).toBe(".trellis/spec/backend/medium.md");
    expect(parsed.orphans).toEqual([".trellis/spec/backend/orphan.md"]);
    expect(parsed.brokenLinks).toEqual([
      { source: ".trellis/spec/backend/index.md", target: "./missing.md" },
    ]);
    expect(parsed.deadGlobs).toEqual([
      {
        source: ".trellis/spec/backend/big.md",
        pattern: "nonexistent/**/*.java",
      },
    ]);
    expect(parsed.summary.dsStoreCount).toBe(1);
    expect(parsed.summary.backupCount).toBe(3);
    expect(parsed.summary.excessBackups).toBe(1);

    // --strict fails with exit code 1 when hard issues exist
    const strictRes = runPy(tmpDir, ".trellis/scripts/task.py", [
      "spec-check",
      "--strict",
    ]);
    expect(strictRes.status).toBe(1);

    // Session context surfaces concise one-line warning
    const ctx = runPy(tmpDir, ".trellis/scripts/get_context.py");
    expect(ctx.status).toBe(0);
    expect(ctx.stdout).toContain("Spec health:");
    expect(ctx.stdout).toContain("1 oversized");
    expect(ctx.stdout).toContain("1 orphan");
    expect(ctx.stdout).toContain("1 broken link(s)");
  });

  it("counts physical lines accurately without trailing-newline off-by-one", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "index.md"),
      "# Backend\n- [Lines](./lines.md)\n",
    );
    // 5 physical lines ending with a trailing LF (must report 5, not 6)
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "lines.md"),
      "---\nname: lines\n---\n\n# Body\n",
    );

    const res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "spec-check",
      "--json",
    ]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      summary: { totalLines: number };
    };
    // index.md has 2 physical lines + lines.md has 5 physical lines = 7
    expect(parsed.summary.totalLines).toBe(7);
  });

  it("preserves brace globs in inline paths arrays, decodes %20 links, enforces path-exact orphan detection, and includes untracked/CJK git files", () => {
    // Initialize a real git repo to exercise `git ls-files` path (including untracked + CJK files)
    execFileSync("git", ["init"], { cwd: tmpDir, stdio: "ignore" });
    fs.mkdirSync(path.join(tmpDir, "src", "foo"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "src", "foo", "中文.ts"), "export {};\n");
    // Leave src/foo/中文.ts untracked to confirm --others --exclude-standard discovers it

    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "frontend"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "index.md"),
      "# Backend\n- [OAuth](./oauth.md)\n- [Spaced](./my%20doc.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "oauth.md"),
      '---\npaths: ["src/{foo,bar}/**/*.ts"]\n---\n# OAuth\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "my doc.md"),
      "# Spaced Doc\n",
    );
    // Unindexed auth.md must NOT be masked by oauth.md or by frontend/index.md -> ./auth.md
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "backend", "auth.md"),
      "# Unindexed Backend Auth\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "frontend", "index.md"),
      "# Frontend\n- [Auth](./auth.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "spec", "frontend", "auth.md"),
      "# Frontend Auth\n",
    );

    const res = runPy(tmpDir, ".trellis/scripts/task.py", [
      "spec-check",
      "--json",
    ]);
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      orphans: string[];
      brokenLinks: { source: string; target: string }[];
      deadGlobs: { source: string; pattern: string }[];
    };

    expect(parsed.deadGlobs).toEqual([]);
    expect(parsed.brokenLinks).toEqual([]);
    expect(parsed.orphans).toEqual([".trellis/spec/backend/auth.md"]);
  });
});
