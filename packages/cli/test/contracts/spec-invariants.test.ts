import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildStructuredFileSpecs } from "../../src/utils/managed-removal.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const PY = process.platform === "win32" ? "python" : "python3";

const VERIFIED_ANTIGRAVITY_TOOLS = new Set([
  "read_file",
  "edit_file",
  "write_file",
  "run_command",
  "search_web",
]);

function collectFiles(root: string, ignoreNames: Set<string>): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ignoreNames.has(entry.name) || entry.name.endsWith(".pyc")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).split(path.sep).join("/");
        out.set(rel, fs.readFileSync(full));
      }
    }
  };
  walk(root);
  return out;
}

describe("Executable spec invariants (migrated from prose specs)", () => {
  it("dogfood .trellis/scripts matches packages/cli/src/templates/trellis/scripts byte-for-byte", () => {
    const ignore = new Set(["__pycache__", ".DS_Store"]);
    const live = collectFiles(path.join(REPO_ROOT, ".trellis/scripts"), ignore);
    const tpl = collectFiles(
      path.join(REPO_ROOT, "packages/cli/src/templates/trellis/scripts"),
      ignore,
    );
    expect([...live.keys()].sort()).toEqual([...tpl.keys()].sort());
    for (const [rel, buf] of live) {
      expect(tpl.get(rel)?.equals(buf), `drift in scripts/${rel}`).toBe(true);
    }
  });

  it("dogfood shared-hooks directories match packages/cli/src/templates/shared-hooks byte-for-byte", () => {
    const tplDir = path.join(REPO_ROOT, "packages/cli/src/templates/shared-hooks");
    const hookDirs: { dir: string; skip: Set<string> }[] = [
      { dir: ".agents/hooks", skip: new Set() },
      { dir: ".claude/hooks", skip: new Set() },
      { dir: ".cursor/hooks", skip: new Set() },
      { dir: ".codex/hooks", skip: new Set(["session-start.py"]) },
    ];
    for (const { dir, skip } of hookDirs) {
      const absDir = path.join(REPO_ROOT, dir);
      if (!fs.existsSync(absDir)) continue;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".py") || skip.has(entry.name)) {
          continue;
        }
        const tplPath = path.join(tplDir, entry.name);
        expect(fs.existsSync(tplPath), `${dir}/${entry.name} missing from shared-hooks`).toBe(true);
        const liveBuf = fs.readFileSync(path.join(absDir, entry.name));
        const tplBuf = fs.readFileSync(tplPath);
        expect(liveBuf.equals(tplBuf), `drift in ${dir}/${entry.name}`).toBe(true);
      }
    }
  });

  it("native workflow.md and Pi extension dogfood mirrors match CLI templates byte-for-byte", () => {
    const liveWf = fs.readFileSync(path.join(REPO_ROOT, ".trellis/workflow.md"));
    expect(
      liveWf.equals(
        fs.readFileSync(
          path.join(REPO_ROOT, "packages/cli/src/templates/trellis/workflow.md"),
        ),
      ),
    ).toBe(true);
    expect(
      liveWf.equals(
        fs.readFileSync(
          path.join(REPO_ROOT, "marketplace/workflows/native/workflow.md"),
        ),
      ),
    ).toBe(true);

    expect(
      fs
        .readFileSync(path.join(REPO_ROOT, ".pi/extensions/trellis/index.ts"))
        .equals(
          fs.readFileSync(
            path.join(
              REPO_ROOT,
              "packages/cli/src/templates/pi/extensions/trellis/index.ts.txt",
            ),
          ),
        ),
    ).toBe(true);
  });

  it("Antigravity custom agents mirror templates and declare only verified tools with mainAgent: false", () => {
    const tplDir = path.join(REPO_ROOT, "packages/cli/src/templates/antigravity/agents");
    const liveDir = path.join(REPO_ROOT, ".agents/agents");
    for (const name of [
      "trellis-implement.md",
      "trellis-check.md",
      "trellis-research.md",
    ]) {
      const tplBuf = fs.readFileSync(path.join(tplDir, name));
      const liveBuf = fs.readFileSync(path.join(liveDir, name));
      expect(liveBuf.equals(tplBuf), `drift in .agents/agents/${name}`).toBe(true);

      const text = tplBuf.toString("utf-8");
      const fmMatch = text.match(/^---\n([\s\S]*?)\n---/);
      expect(fmMatch, `${name} missing YAML frontmatter`).not.toBeNull();
      const fm = fmMatch?.[1] ?? "";
      expect(fm).toMatch(/^subagent:\s*true$/m);
      expect(fm).toMatch(/^mainAgent:\s*false$/m);
      expect(fm).not.toContain("excludeDefaultComponents");

      const toolsBlock = fm.match(/^tools:\n((?: {2}- [^\n]+\n?)+)/m);
      expect(toolsBlock, `${name} missing explicit tools allowlist`).not.toBeNull();
      const tools = (toolsBlock?.[1] ?? "")
        .split("\n")
        .map((line) => line.replace(/^\s*-\s*/, "").trim())
        .filter(Boolean);
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(
          VERIFIED_ANTIGRAVITY_TOOLS.has(tool),
          `${name} declares unverified Antigravity tool "${tool}"`,
        ).toBe(true);
      }
      if (name === "trellis-implement.md" || name === "trellis-check.md") {
        expect(tools).toEqual([
          "read_file",
          "edit_file",
          "write_file",
          "run_command",
        ]);
      } else {
        expect(tools).toContain("search_web");
      }
    }
  });

  it("CLAUDE_PROJECT_DIR remains strictly the last key in detect_platform env_map", () => {
    const runtimePath = path.join(
      REPO_ROOT,
      "packages/cli/src/templates/shared-hooks/_hook_runtime.py",
    );
    const lastKey = execFileSync(
      PY,
      [
        "-c",
        [
          "import ast, pathlib, sys",
          "tree = ast.parse(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))",
          "for node in ast.walk(tree):",
          "    if isinstance(node, ast.FunctionDef) and node.name == 'detect_platform':",
          "        for stmt in node.body:",
          "            if isinstance(stmt, ast.Assign) and any(isinstance(t, ast.Name) and t.id == 'env_map' for t in stmt.targets):",
          "                keys = [k.value for k in stmt.value.keys]",
          "                print(keys[-1])",
          "                sys.exit(0)",
          "raise SystemExit('env_map not found')",
        ].join("\n"),
        runtimePath,
      ],
      { encoding: "utf-8", timeout: 15_000, maxBuffer: 10 * 1024 * 1024 },
    ).trim();
    expect(lastKey).toBe("CLAUDE_PROJECT_DIR");
  });

  it("buildStructuredFileSpecs covers AGENTS.md and all structured config file classes", () => {
    const specs = buildStructuredFileSpecs();
    const paths = [...specs.keys()];
    expect(paths).toContain("AGENTS.md");
    expect(paths.some((p) => p.endsWith("settings.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith("hooks.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith("package.json"))).toBe(true);
    expect(paths.some((p) => p.endsWith("config.toml"))).toBe(true);
  });

  it("task.py spec-check --drift reports zero hard, drift, or soft-ceiling issues", () => {
    const raw = execFileSync(
      PY,
      [
        path.join(REPO_ROOT, ".trellis/scripts/task.py"),
        "spec-check",
        "--drift",
        "--json",
      ],
      { cwd: REPO_ROOT, encoding: "utf-8", timeout: 30_000, maxBuffer: 10 * 1024 * 1024 },
    );
    const report = JSON.parse(raw) as {
      summary: {
        oversizedCount: number;
        softOversizedCount: number;
        orphanCount: number;
        brokenLinkCount: number;
        deadGlobCount: number;
        driftIssues: number;
      };
    };
    expect(report.summary.oversizedCount).toBe(0);
    expect(report.summary.softOversizedCount).toBe(0);
    expect(report.summary.orphanCount).toBe(0);
    expect(report.summary.brokenLinkCount).toBe(0);
    expect(report.summary.deadGlobCount).toBe(0);
    expect(report.summary.driftIssues).toBe(0);
  });
});
