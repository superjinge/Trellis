/**
 * Tests for deterministic `.trellis/spec/` drift signals (`common/spec_check.py --drift`),
 * hot-path zero-subprocess guarantees, CLI exit semantics, and bundled skill sync.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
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
  throw new Error("python3 is required to run spec_check drift tests");
}

const PYTHON = findPython();

function copyScripts(destRoot: string): void {
  const destScripts = path.join(destRoot, ".trellis", "scripts");
  fs.cpSync(TEMPLATE_SCRIPTS, destScripts, {
    recursive: true,
    filter: (src) => !src.includes("__pycache__"),
  });
}

function runPyCode(
  cwd: string,
  code: string,
  env?: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(PYTHON, ["-c", code], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...env },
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

function git(
  cwd: string,
  args: string[],
  dateIso?: string,
): void {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test Dev",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test Dev",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  if (dateIso) {
    env.GIT_AUTHOR_DATE = dateIso;
    env.GIT_COMMITTER_DATE = dateIso;
  }
  execFileSync("git", args, {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function daysAgoIso(days: number): string {
  const ms = Date.now() - days * 86_400_000;
  return new Date(ms).toISOString();
}

interface DriftReportJson {
  summary: {
    totalSpecs: number;
    driftChecked: boolean;
    staleSpecCount: number;
    deadCodeRefCount: number;
    overlappingGlobCount: number;
    placeholderCount: number;
    driftIssues: number;
    totalIssues: number;
    oversizedCount: number;
    orphanCount: number;
    brokenLinkCount: number;
    deadGlobCount: number;
  };
  staleSpecs: {
    path: string;
    commitsBehind: number;
    daysStale: number;
    specUpdatedAt: string;
    latestCodeCommitAt: string;
    timestampSource: "git" | "mtime";
    matchedFileCount: number;
  }[];
  deadCodeRefs: { source: string; target: string }[];
  overlappingGlobs: {
    specA: string;
    specB: string;
    overlapCount: number;
    sampleFiles: string[];
  }[];
  placeholders: { source: string; line: number; match: string }[];
}

function runSpecCheckJson(
  cwd: string,
  opts: { checkDrift?: boolean; strict?: boolean; useNamespace?: boolean } = {},
): { status: number; report: DriftReportJson; stderr: string } {
  const { checkDrift = true, strict = false, useNamespace = false } = opts;
  const pyCode = useNamespace
    ? `
import argparse, sys
sys.path.insert(0, ".trellis/scripts")
from common.spec_check import cmd_spec_check
ns = argparse.Namespace(json=True, strict=${strict ? "True" : "False"}, drift=${checkDrift ? "True" : "False"})
sys.exit(cmd_spec_check(ns))
`
    : `
import sys
from pathlib import Path
sys.path.insert(0, ".trellis/scripts")
from common.spec_check import cmd_spec_check
sys.exit(cmd_spec_check(Path("."), as_json=True, strict=${strict ? "True" : "False"}, check_drift=${checkDrift ? "True" : "False"}))
`;
  const res = runPyCode(cwd, pyCode);
  return {
    status: res.status,
    report: JSON.parse(res.stdout) as DriftReportJson,
    stderr: res.stderr,
  };
}

describe("spec_check.py --drift", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-spec-drift-"));
    copyScripts(tmpDir);
    fs.mkdirSync(path.join(tmpDir, ".trellis", "spec", "backend"), {
      recursive: true,
    });
    fs.mkdirSync(path.join(tmpDir, "src", "api"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "src", "billing"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "src", "fresh"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("detects stale git-tracked specs sorted by commitsBehind and skips recent or low-churn specs", () => {
    git(tmpDir, ["init"]);

    fs.writeFileSync(path.join(tmpDir, "src/api/handler.ts"), "export const v = 0;\n");
    fs.writeFileSync(path.join(tmpDir, "src/billing/invoice.ts"), "export const v = 0;\n");
    fs.writeFileSync(path.join(tmpDir, "src/fresh/worker.ts"), "export const v = 0;\n");

    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [API](./api.md)\n- [Billing](./billing.md)\n- [Fresh](./fresh.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/api.md"),
      '---\npaths:\n  - "src/api/**/*.ts"\n---\n# API\nUses `src/api/handler.ts`.\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/billing.md"),
      '---\npaths:\n  - "src/billing/**/*.ts"\n---\n# Billing\nUses `src/billing/invoice.ts`.\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/fresh.md"),
      '---\npaths:\n  - "src/fresh/**/*.ts"\n---\n# Fresh\nUses `src/fresh/worker.ts`.\n',
    );

    // Baseline commit 25 days ago for api + billing + index
    git(tmpDir, ["add", "."]);
    git(tmpDir, ["commit", "-m", "initial specs and code"], daysAgoIso(25));

    // Refresh fresh.md 2 days ago (below 14-day threshold even with 6 subsequent commits)
    fs.appendFileSync(
      path.join(tmpDir, ".trellis/spec/backend/fresh.md"),
      "Updated recently.\n",
    );
    git(tmpDir, ["add", ".trellis/spec/backend/fresh.md"]);
    git(tmpDir, ["commit", "-m", "refresh fresh spec"], daysAgoIso(2));

    // 7 commits touching src/api/handler.ts
    for (let i = 1; i <= 7; i++) {
      fs.writeFileSync(
        path.join(tmpDir, "src/api/handler.ts"),
        `export const v = ${i};\n`,
      );
      git(tmpDir, ["add", "src/api/handler.ts"]);
      git(tmpDir, ["commit", "-m", `api change ${i}`], daysAgoIso(20 - i));
    }

    // 5 commits touching src/billing/invoice.ts (meets threshold 5, fewer than api's 7)
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(tmpDir, "src/billing/invoice.ts"),
        `export const v = ${i};\n`,
      );
      git(tmpDir, ["add", "src/billing/invoice.ts"]);
      git(tmpDir, ["commit", "-m", `billing change ${i}`], daysAgoIso(18 - i));
    }

    // 6 commits touching src/fresh/worker.ts within the last day (fresh.md is only 2d old)
    for (let i = 1; i <= 6; i++) {
      fs.writeFileSync(
        path.join(tmpDir, "src/fresh/worker.ts"),
        `export const v = ${i};\n`,
      );
      git(tmpDir, ["add", "src/fresh/worker.ts"]);
      git(tmpDir, ["commit", "-m", `fresh change ${i}`], daysAgoIso(1));
    }

    const { status, report } = runSpecCheckJson(tmpDir, {
      checkDrift: true,
      strict: false,
    });
    expect(status).toBe(0);
    expect(report.summary.driftChecked).toBe(true);
    expect(report.summary.staleSpecCount).toBe(2);

    // Sorted descending by commitsBehind: api (7) before billing (5); fresh excluded (<14d)
    expect(report.staleSpecs.map((s) => s.path)).toEqual([
      ".trellis/spec/backend/api.md",
      ".trellis/spec/backend/billing.md",
    ]);
    expect(report.staleSpecs[0].commitsBehind).toBe(7);
    expect(report.staleSpecs[0].daysStale).toBeGreaterThanOrEqual(24);
    expect(report.staleSpecs[0].timestampSource).toBe("git");
    expect(report.staleSpecs[0].matchedFileCount).toBe(1);
    expect(report.staleSpecs[1].commitsBehind).toBe(5);
    expect(report.staleSpecs[1].timestampSource).toBe("git");
  });

  it("falls back to file mtime when .trellis/ is gitignored", () => {
    git(tmpDir, ["init"]);
    fs.writeFileSync(path.join(tmpDir, ".gitignore"), "/.trellis/\n");
    fs.writeFileSync(path.join(tmpDir, "src/billing/invoice.ts"), "export const v = 0;\n");

    git(tmpDir, ["add", ".gitignore", "src/billing/invoice.ts"]);
    git(tmpDir, ["commit", "-m", "initial commit"], daysAgoIso(30));

    // Create gitignored spec files and backdate billing.md mtime to 22 days ago
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [Billing](./billing.md)\n",
    );
    const billingSpec = path.join(tmpDir, ".trellis/spec/backend/billing.md");
    fs.writeFileSync(
      billingSpec,
      '---\npaths:\n  - "src/billing/**/*.ts"\n---\n# Billing\n',
    );
    const oldDate = new Date(Date.now() - 22 * 86_400_000);
    fs.utimesSync(billingSpec, oldDate, oldDate);

    // 5 subsequent commits after the spec's mtime
    for (let i = 1; i <= 5; i++) {
      fs.writeFileSync(
        path.join(tmpDir, "src/billing/invoice.ts"),
        `export const v = ${i};\n`,
      );
      git(tmpDir, ["add", "src/billing/invoice.ts"]);
      git(tmpDir, ["commit", "-m", `billing update ${i}`], daysAgoIso(15 - i));
    }

    const { status, report } = runSpecCheckJson(tmpDir, {
      checkDrift: true,
      useNamespace: true,
    });
    expect(status).toBe(0);
    expect(report.staleSpecs).toHaveLength(1);
    expect(report.staleSpecs[0].path).toBe(".trellis/spec/backend/billing.md");
    expect(report.staleSpecs[0].timestampSource).toBe("mtime");
    expect(report.staleSpecs[0].commitsBehind).toBe(5);
    expect(report.staleSpecs[0].daysStale).toBeGreaterThanOrEqual(21);
  });

  it("detects dead code path refs while ignoring placeholders, external prefixes, code fences, and existing files", () => {
    fs.writeFileSync(path.join(tmpDir, "src/api/handler.ts"), "export {};\n");
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [API](./api.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/api.md"),
      [
        "# API Guidelines",
        "",
        "- Existing file: `src/api/handler.ts` and with line range `src/api/handler.ts:1-5`.",
        "- Real dead ref: `src/api/removed.ts` and line-anchored `src/billing/gone.ts:42`.",
        "- Ignored placeholders: `src/<module>/index.ts`, `src/{api,billing}/foo.ts`, `src/**/*.ts`, `src/.../bar.ts`.",
        "- Ignored external/other-repo prefix (dir does not exist in repo): `his-other-repo/src/Foo.java`.",
        "- Ignored example paths: `path/to/file.ts`, `example/demo.ts`, `examples/app.ts`.",
        "- Ignored URLs, absolute paths, and commands: `https://example.com/a/b.ts`, `/usr/local/bin/app.py`, `python3 src/not_a_ref.py`.",
        "- Ignored hidden tool dirs: `.claude/hooks/missing.py`, `.trellis/tasks/01-01-demo/task.json`.",
        "",
        "```ts",
        "// Inside fenced code block — must be ignored:",
        "// see `src/api/inside-fence-missing.ts`",
        "```",
      ].join("\n"),
    );

    const { status, report } = runSpecCheckJson(tmpDir, { checkDrift: true });
    expect(status).toBe(0);
    // Non-git repo gracefully returns empty staleSpecs
    expect(report.staleSpecs).toEqual([]);
    expect(report.deadCodeRefs).toEqual([
      { source: ".trellis/spec/backend/api.md", target: "src/api/removed.ts" },
      { source: ".trellis/spec/backend/api.md", target: "src/billing/gone.ts" },
    ]);
  });

  it("detects overlapping paths globs across non-index specs and aggregates by pair", () => {
    fs.writeFileSync(path.join(tmpDir, "src/api/a.ts"), "export {};\n");
    fs.writeFileSync(path.join(tmpDir, "src/api/b.ts"), "export {};\n");
    fs.writeFileSync(path.join(tmpDir, "src/api/c.ts"), "export {};\n");
    fs.writeFileSync(path.join(tmpDir, "src/billing/x.ts"), "export {};\n");

    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      [
        "---",
        'paths: ["src/**/*.ts"]',
        "---",
        "# Backend",
        "- [All API](./all-api.md)",
        "- [Hot API](./hot-api.md)",
        "- [Billing](./billing.md)",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/all-api.md"),
      '---\npaths:\n  - "src/api/**/*.ts"\n---\n# All API\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/hot-api.md"),
      '---\npaths:\n  - "src/api/a.ts"\n  - "src/api/b.ts"\n---\n# Hot API\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/billing.md"),
      '---\npaths:\n  - "src/billing/**/*.ts"\n---\n# Billing\n',
    );

    const { status, report } = runSpecCheckJson(tmpDir, { checkDrift: true });
    expect(status).toBe(0);
    // index.md must NOT be included; only (all-api.md, hot-api.md) overlaps on 2 files
    expect(report.overlappingGlobs).toEqual([
      {
        specA: ".trellis/spec/backend/all-api.md",
        specB: ".trellis/spec/backend/hot-api.md",
        overlapCount: 2,
        sampleFiles: ["src/api/a.ts", "src/api/b.ts"],
      },
    ]);
  });

  it("detects residual template placeholders outside code blocks and inline code", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [Draft](./draft.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/draft.md"),
      [
        "# Draft Spec",
        "",
        "Normal prose discussing placeholder substitution must NOT trigger.",
        "Inline code mentioning `To be filled` or `[placeholder]` must NOT trigger.",
        "",
        "(To be filled by the team)",
        "TODO: fill with real examples",
        "<!-- placeholder: add error handling rules -->",
        "Section body [PLACEHOLDER]",
        "",
        "```markdown",
        "(To be filled inside code fence)",
        "TODO: fill inside code fence",
        "```",
      ].join("\n"),
    );

    const { status, report } = runSpecCheckJson(tmpDir, { checkDrift: true });
    expect(status).toBe(0);
    expect(report.placeholders).toEqual([
      { source: ".trellis/spec/backend/draft.md", line: 6, match: "To be filled" },
      { source: ".trellis/spec/backend/draft.md", line: 7, match: "TODO: fill" },
      { source: ".trellis/spec/backend/draft.md", line: 8, match: "<!-- placeholder" },
      { source: ".trellis/spec/backend/draft.md", line: 9, match: "[PLACEHOLDER]" },
    ]);
  });

  it("keeps drift signals advisory unless --strict is set, and leaves default non-drift check unchanged", () => {
    fs.writeFileSync(path.join(tmpDir, "src/api/handler.ts"), "export {};\n");
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [API](./api.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/api.md"),
      '---\npaths:\n  - "src/api/**/*.ts"\n---\n# API\nDead ref `src/api/missing.ts`.\n(To be filled)\n',
    );

    // Default (check_drift=False) with --strict: 0 hard issues -> exit 0, drift arrays empty
    const noDriftStrict = runSpecCheckJson(tmpDir, {
      checkDrift: false,
      strict: true,
    });
    expect(noDriftStrict.status).toBe(0);
    expect(noDriftStrict.report.summary.driftChecked).toBe(false);
    expect(noDriftStrict.report.summary.driftIssues).toBe(0);
    expect(noDriftStrict.report.deadCodeRefs).toEqual([]);
    expect(noDriftStrict.report.placeholders).toEqual([]);

    // With --drift (no --strict): advisory exit 0, drift issues reported
    const driftAdvisory = runSpecCheckJson(tmpDir, {
      checkDrift: true,
      strict: false,
    });
    expect(driftAdvisory.status).toBe(0);
    expect(driftAdvisory.report.summary.driftChecked).toBe(true);
    expect(driftAdvisory.report.summary.driftIssues).toBe(2);

    // With --drift AND --strict: exit 1 even though hard issues are 0
    const driftStrict = runSpecCheckJson(tmpDir, {
      checkDrift: true,
      strict: true,
    });
    expect(driftStrict.status).toBe(1);
    expect(driftStrict.report.summary.oversizedCount).toBe(0);
    expect(driftStrict.report.summary.brokenLinkCount).toBe(0);
    expect(driftStrict.report.summary.orphanCount).toBe(0);
    expect(driftStrict.report.summary.deadGlobCount).toBe(0);
    expect(driftStrict.report.summary.driftIssues).toBe(2);

    // Human-readable output also renders drift sections and respects --strict
    const textRes = runPyCode(
      tmpDir,
      `
import sys
from pathlib import Path
sys.path.insert(0, ".trellis/scripts")
from common.spec_check import cmd_spec_check
sys.exit(cmd_spec_check(Path("."), as_json=False, strict=True, check_drift=True))
`,
    );
    expect(textRes.status).toBe(1);
    expect(textRes.stdout).toContain("Dead code path references");
    expect(textRes.stdout).toContain("src/api/missing.ts");
    expect(textRes.stdout).toContain("Template placeholder residue");
    expect(textRes.stdout).toContain("2 drift");
  });

  it("keeps get_spec_health_summary hot path zero-subprocess with zero drift overhead", () => {
    fs.writeFileSync(path.join(tmpDir, "src/api/handler.ts"), "export {};\n");
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/index.md"),
      "# Backend\n- [API](./api.md)\n",
    );
    fs.writeFileSync(
      path.join(tmpDir, ".trellis/spec/backend/api.md"),
      '---\npaths:\n  - "src/api/**/*.ts"\n---\n# API\nDead ref `src/api/missing.ts`.\n(To be filled)\n',
    );

    const res = runPyCode(
      tmpDir,
      `
import json, sys
from pathlib import Path
sys.path.insert(0, ".trellis/scripts")
import common.spec_check as sc

git_calls = 0
orig_run_git = sc.run_git
def counting_run_git(*args, **kwargs):
    global git_calls
    git_calls += 1
    return orig_run_git(*args, **kwargs)

sc.run_git = counting_run_git
summary = sc.get_spec_health_summary(Path("."))
print(json.dumps({"gitCalls": git_calls, "summary": summary}))
`,
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      gitCalls: number;
      summary: string | null;
    };
    expect(parsed.gitCalls).toBe(0);
    expect(parsed.summary).toBeNull();
  });

  it("keeps .trellis/scripts/common/spec_check.py and bundled trellis-spec-bootstrap mirrors byte-identical", () => {
    const templateSpecCheck = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "packages/cli/src/templates/trellis/scripts/common/spec_check.py",
      ),
    );
    const mirroredSpecCheck = fs.readFileSync(
      path.join(REPO_ROOT, ".trellis/scripts/common/spec_check.py"),
    );
    expect(Buffer.compare(templateSpecCheck, mirroredSpecCheck)).toBe(0);

    const templateSkillMd = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "packages/cli/src/templates/common/bundled-skills/trellis-spec-bootstrap/SKILL.md",
      ),
    );
    const mirroredSkillMd = fs.readFileSync(
      path.join(REPO_ROOT, ".agents/skills/trellis-spec-bootstrap/SKILL.md"),
    );
    expect(Buffer.compare(templateSkillMd, mirroredSkillMd)).toBe(0);
    expect(templateSkillMd.toString("utf-8")).toContain("Audit & Refresh Mode");
    expect(templateSkillMd.toString("utf-8")).toContain(
      "references/spec-audit-refresh.md",
    );

    const templateAuditRef = fs.readFileSync(
      path.join(
        REPO_ROOT,
        "packages/cli/src/templates/common/bundled-skills/trellis-spec-bootstrap/references/spec-audit-refresh.md",
      ),
    );
    const mirroredAuditRef = fs.readFileSync(
      path.join(
        REPO_ROOT,
        ".agents/skills/trellis-spec-bootstrap/references/spec-audit-refresh.md",
      ),
    );
    expect(Buffer.compare(templateAuditRef, mirroredAuditRef)).toBe(0);
    expect(templateAuditRef.toString("utf-8")).toContain("spec-check --drift --json");
    expect(templateAuditRef.toString("utf-8")).toContain("spec-check --strict");
  });
});
