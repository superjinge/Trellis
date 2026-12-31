/**
 * Cross-repo Golden Contract runner (Trellis side).
 *
 * Loads versioned JSON fixtures from `contracts/golden/*.json` (mirrored
 * byte-for-byte in `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/`) and
 * asserts exact semantic parity across Trellis TS & Python implementations.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  reduceChannelMetadata,
  reduceThreads,
  reduceWorkerRegistry,
  type ChannelEvent,
} from "@mindfoldhq/trellis-core/channel";
import {
  canStartTaskStatus,
  inferTaskPhase,
  isTerminalTaskStatus,
  KNOWN_TASK_STATUSES,
  TERMINAL_TASK_STATUSES,
} from "@mindfoldhq/trellis-core/task";
import { validateWorkflowContent } from "../../src/utils/workflow-validator.js";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const GOLDEN_DIR = path.join(REPO_ROOT, "contracts", "golden");
const SCRIPTS_DIR = path.join(
  REPO_ROOT,
  "packages/cli/src/templates/trellis/scripts",
);

function findPython(): string | null {
  for (const cmd of process.platform === "win32" ? ["py", "python"] : ["python3", "python"]) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore" });
      return cmd;
    } catch {
      /* try next */
    }
  }
  return null;
}

const PYTHON = findPython();

function loadGolden<T>(fileName: string): T & { schemaVersion: number } {
  const full = path.join(GOLDEN_DIR, fileName);
  const parsed = JSON.parse(fs.readFileSync(full, "utf8")) as T & {
    schemaVersion: number;
  };
  expect(parsed.schemaVersion, `${fileName} schemaVersion`).toBe(1);
  return parsed;
}

function runPyJson<T>(script: string, input: unknown): T {
  if (!PYTHON) throw new Error("python unavailable");
  const out = execFileSync(PYTHON, ["-c", script], {
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  return JSON.parse(out) as T;
}

interface TaskHierarchyGolden {
  displayStatusCases: {
    id: string;
    parent: { dir: string; status: string; archived: boolean; children: string[] };
    children: { dir: string; status: string; archived: boolean; parent: string }[];
    expectedDisplayStatus: string;
    expectedCompleted: number;
    expectedTotal: number;
  }[];
  cycleCases: {
    id: string;
    nodes: {
      dir: string;
      status: string;
      assignee: string;
      parent: string | null;
      children: string[];
    }[];
    expectedAllDirs: string[];
  }[];
  filterDescendantCase: {
    developer: string;
    nodes: {
      dir: string;
      status: string;
      assignee: string;
      parent: string | null;
      children: string[];
    }[];
    expectedMineVisible: { dir: string; indent: number }[];
  };
}

interface WorktreeRootsGolden {
  layouts: {
    id: string;
    dirs: string[];
    files: Record<string, string>;
    symlinks: Record<string, string>;
    queries: {
      path: string;
      expectedCodeRoot: string | null;
      expectedTrellisRoot: string | null;
      expectedIsLinkedWorktree: boolean;
      expectedPythonCodeRoot?: string | null;
      expectedPythonTrellisRoot?: string | null;
      expectedPythonIsLinkedWorktree?: boolean;
    }[];
  }[];
  familyBoundaryCases: {
    family: string[];
    candidate: string;
    expected: boolean;
  }[];
}

interface HookEventsGolden {
  stdoutPolicyCases: {
    agent: string;
    event: string;
    expected: string | null;
  }[];
  classifyToolCases: {
    toolName: string;
    command: string;
    skill: string;
    subagentType: string | null;
    expected: string;
  }[];
  extractTaskDirCases: {
    text: string;
    expected: string | null;
  }[];
  timestampCases: {
    raw: number;
    expectedSeconds: number;
  }[];
}

interface WorkflowSelectionGolden {
  precedenceCases: {
    id: string;
    taskWorkflow: string | null;
    developerWorkflow: string | null;
    configYaml: string;
    existingVariants: string[];
    hasGlobalWorkflow: boolean;
    expectedId: string | null;
    expectedSourcePath: string;
    expectWarning: boolean;
  }[];
  specBudgetCases: {
    id: string;
    configYaml: string;
    expectedHardMaxBytes: number;
    expectedSoftMaxChars: number;
  }[];
  utf8TruncationCases: {
    id: string;
    input: string;
    cap: number;
    expectedHex: string;
  }[];
  capabilityCases: {
    id: string;
    markdown: string;
    expectedFrontmatterCapabilities: {
      requireContextManifests: boolean;
      requireBranchOnArchive: boolean;
      subagents: boolean;
    };
  }[];
}

interface TaskLifecycleGolden {
  knownStatuses: string[];
  terminalStatuses: string[];
  startEligibilityCases: {
    id: string;
    status: string;
    archived: boolean;
    allowed: boolean;
    expectedStatusAfterStart: string | null;
  }[];
  phaseProjectionCases: {
    id: string;
    status: string;
    archived: boolean;
    hasPrd: boolean;
    recordCommit: string | null;
    isTaskBranchClean: boolean | null;
    expectedCorePhase: string;
    expectedSwiftPhase: string;
  }[];
  childrenProgressCases: {
    id: string;
    children: string[];
    activeStatuses: Record<string, string>;
    archivedNames: string[];
    expectedCompleted: number;
    expectedTotal: number;
  }[];
}

interface SessionLifecycleGolden {
  description: string;
  staleGraceCases: {
    id: string;
    activeTimeoutSeconds: number;
    registeredTimeoutSeconds: number;
    initialEvent: {
      sessionId: string;
      agentKind: string;
      project: string;
      eventName: string;
      timestamp: number;
    };
    checks?: {
      now: number;
      expectedRetained: boolean;
      expectedStatus: string | null;
      expectedStaleSince: number | null;
    }[];
    staleAt?: number;
    recoveryEvent?: {
      sessionId: string;
      agentKind: string;
      project: string;
      eventName: string;
      timestamp: number;
    };
    expectedStatus?: string;
    expectedStaleSince?: number | null;
  }[];
  sameSecondOrderingCases: {
    id: string;
    firstEvent: { eventName: string; isError: boolean; timestamp: number };
    secondEvent: { eventName: string; isError: boolean; timestamp: number };
    expectedSecondAccepted: boolean;
    expectedStatus: string;
    expectedEventName: string;
  }[];
  statusDerivationCases: {
    id: string;
    eventName: string;
    isError: boolean;
    expectedStatus: string;
    expectedOutcome: string;
  }[];
  taskIdUpdateCases: {
    id: string;
    initialTaskId: string;
    nextTaskId: string | null;
    expectedTaskId: string | null;
  }[];
  focusCases: {
    holdClock: {
      currentAcquiredAt: number;
      currentLastChangedAt: number;
      holdCheckNow: number;
      releaseCheckNow: number;
      expectedHold: boolean;
      expectedRelease: boolean;
    };
    equalScoreAntiPingPong: {
      currentDir: string;
      challengerDir: string;
      expectedFocusedDir: string;
    };
    urgentSessionNoSplitBrain: {
      projectA: string;
      projectB: string;
      sessionBId: string;
      expectedStatus: string;
      expectedFocusedTaskKey: string | null;
      expectedFocusedProjectPath: string;
      expectedFocusedSessionId: string;
    };
    taskStatusPriority: {
      id: string;
      recordStatus: string;
      sessionStatus: string | null;
      expectedStatus: string;
    }[];
  };
}

describe.skipIf(!PYTHON)("cross-repo golden contracts (Trellis side)", () => {
  it("task-hierarchy-v1.json matches Python tasks.py & task.py list", () => {
    const fixture = loadGolden<TaskHierarchyGolden>("task-hierarchy-v1.json");
    const pyScript = `
import argparse, io, json, os, re, shutil, sys, tempfile
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import task as task_cli
from common.tasks import display_task_status, children_progress, get_archived_task_names
from common.types import TaskInfo
from common.io import write_json

fx = json.load(sys.stdin)
results = {"display": [], "cycles": [], "filter": []}

for c in fx["displayStatusCases"]:
    all_statuses = {c["parent"]["dir"]: c["parent"]["status"]}
    archived = set()
    for ch in c["children"]:
        if ch["archived"]:
            archived.add(ch["dir"])
        else:
            all_statuses[ch["dir"]] = ch["status"]
    pinfo = TaskInfo(
        dir_name=c["parent"]["dir"],
        directory=Path("/x") / c["parent"]["dir"],
        title=c["parent"]["dir"],
        status=c["parent"]["status"],
        assignee="alice",
        priority="P1",
        children=tuple(c["parent"]["children"]),
        parent=None,
        package=None,
        raw={},
    )
    ds = display_task_status(pinfo, all_statuses, archived_names=archived)
    prog = children_progress(pinfo.children, all_statuses, archived_names=archived)
    results["display"].append({"id": c["id"], "displayStatus": ds, "progress": prog})

for cc in fx["cycleCases"]:
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td)
        tdir = repo / ".trellis" / "tasks"
        tdir.mkdir(parents=True)
        (repo / ".trellis" / ".developer").write_text("name=alice\\n", encoding="utf-8")
        for n in cc["nodes"]:
            nd = tdir / n["dir"]
            nd.mkdir()
            write_json(nd / "task.json", {
                "id": n["dir"], "name": n["dir"], "title": n["dir"],
                "description": "d", "status": n["status"], "assignee": n["assignee"],
                "priority": "P2", "parent": n["parent"], "children": n["children"], "subtasks": [],
            })
        prev = os.getcwd()
        os.chdir(repo)
        out = io.StringIO()
        try:
            with redirect_stdout(out), redirect_stderr(io.StringIO()):
                rc = task_cli.cmd_list(argparse.Namespace(mine=False, status=None, json=False))
        finally:
            os.chdir(prev)
        names = [m.group(1) for m in re.finditer(r"^[ \\t]*- ([^/\\r\\n]+)/", out.getvalue(), flags=re.MULTILINE)]
        results["cycles"].append({"id": cc["id"], "rc": rc, "names": sorted(names)})

fc = fx["filterDescendantCase"]
with tempfile.TemporaryDirectory() as td:
    repo = Path(td)
    tdir = repo / ".trellis" / "tasks"
    tdir.mkdir(parents=True)
    (repo / ".trellis" / ".developer").write_text(f"name={fc['developer']}\\n", encoding="utf-8")
    for n in fc["nodes"]:
        nd = tdir / n["dir"]
        nd.mkdir()
        write_json(nd / "task.json", {
            "id": n["dir"], "name": n["dir"], "title": n["dir"],
            "description": "d", "status": n["status"], "assignee": n["assignee"],
            "priority": "P2", "parent": n["parent"], "children": n["children"], "subtasks": [],
        })
    prev = os.getcwd()
    os.chdir(repo)
    out = io.StringIO()
    try:
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            rc = task_cli.cmd_list(argparse.Namespace(mine=True, status=None, json=False))
    finally:
        os.chdir(prev)
    rows = [{"dir": m.group(2), "indent": len(m.group(1))} for m in re.finditer(r"^([ \\t]*)- ([^/\\r\\n]+)/", out.getvalue(), flags=re.MULTILINE)]
    results["filter"] = rows

print(json.dumps(results))
`;
    const actual = runPyJson<{
      display: { id: string; displayStatus: string; progress: string }[];
      cycles: { id: string; rc: number; names: string[] }[];
      filter: { dir: string; indent: number }[];
    }>(pyScript, fixture);

    fixture.displayStatusCases.forEach((c, idx) => {
      expect(actual.display[idx]?.displayStatus, c.id).toBe(
        c.expectedDisplayStatus,
      );
      expect(actual.display[idx]?.progress, `${c.id} progress`).toBe(
        ` [${c.expectedCompleted}/${c.expectedTotal} done]`,
      );
    });
    fixture.cycleCases.forEach((cc, idx) => {
      expect(actual.cycles[idx]?.rc, cc.id).toBe(0);
      expect(actual.cycles[idx]?.names, cc.id).toEqual(
        [...cc.expectedAllDirs].sort(),
      );
    });
    expect(actual.filter).toEqual(
      fixture.filterDescendantCase.expectedMineVisible,
    );
  });

  it("worktree-roots-v1.json matches Python paths.py::find_trellis_roots", () => {
    const fixture = loadGolden<WorktreeRootsGolden>("worktree-roots-v1.json");
    const pyScript = `
import json, os, subprocess, sys, tempfile
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
from common.paths import find_trellis_roots

fx = json.load(sys.stdin)
out = []
for layout in fx["layouts"]:
    with tempfile.TemporaryDirectory() as td:
        base = Path(td).resolve()
        for d in layout["dirs"]:
            (base / d).mkdir(parents=True, exist_ok=True)
        for rel, content in layout["files"].items():
            fp = base / rel
            fp.parent.mkdir(parents=True, exist_ok=True)
            fp.write_text(content, encoding="utf-8")
        for rel, target in layout["symlinks"].items():
            lp = base / rel
            lp.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(target, lp)
        for q in layout["queries"]:
            # Python find_trellis_roots delegates linked-worktree detection to git subprocesses
            # (unlike WorktreeResolver's pure-fs check), so verify synthetic .git-only stubs for
            # non-linked layouts here and test real git worktrees below.
            if layout["id"] in ("dual-root-linked-worktree", "missing-commondir-fallback"):
                continue
            found = find_trellis_roots(base / q["path"])
            if found is None:
                out.append({"id": layout["id"], "path": q["path"], "codeRoot": None, "trellisRoot": None, "linked": False})
            else:
                out.append({
                    "id": layout["id"],
                    "path": q["path"],
                    "codeRoot": found.code_root.relative_to(base).as_posix(),
                    "trellisRoot": found.trellis_root.relative_to(base).as_posix(),
                    "linked": found.is_shared_main_trellis,
                })

# Real git worktree verification matching dual-root-linked-worktree contract.
with tempfile.TemporaryDirectory() as td:
    base = Path(td).resolve()
    main_repo = base / "main-repo"
    wt_dual = base / "wt-dual"
    main_repo.mkdir()
    (main_repo / ".trellis" / "tasks").mkdir(parents=True)
    subprocess.run(["git", "init", "-b", "main"], cwd=main_repo, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "t@t.com"], cwd=main_repo, check=True)
    subprocess.run(["git", "config", "user.name", "t"], cwd=main_repo, check=True)
    (main_repo / "README.md").write_text("hi\\n", encoding="utf-8")
    subprocess.run(["git", "add", "README.md"], cwd=main_repo, check=True)
    subprocess.run(["git", "commit", "-m", "init"], cwd=main_repo, check=True, capture_output=True)
    subprocess.run(["git", "worktree", "add", "-b", "feat/wt", str(wt_dual), "main"], cwd=main_repo, check=True, capture_output=True)
    sub = wt_dual / "Sources" / "Feature"
    sub.mkdir(parents=True)
    for qp in (wt_dual, sub):
        found = find_trellis_roots(qp)
        assert found is not None
        out.append({
            "id": "real-git-dual-root",
            "path": qp.relative_to(base).as_posix(),
            "codeRoot": found.code_root.relative_to(base).as_posix(),
            "trellisRoot": found.trellis_root.relative_to(base).as_posix(),
            "linked": found.is_shared_main_trellis,
        })

print(json.dumps(out))
`;
    const actual = runPyJson<
      {
        id: string;
        path: string;
        codeRoot: string | null;
        trellisRoot: string | null;
        linked: boolean;
      }[]
    >(pyScript, fixture);

    let cursor = 0;
    for (const layout of fixture.layouts) {
      if (
        layout.id === "dual-root-linked-worktree" ||
        layout.id === "missing-commondir-fallback"
      ) {
        continue;
      }
      for (const q of layout.queries) {
        const got = actual[cursor++];
        expect(got, `${layout.id}:${q.path}`).toEqual({
          id: layout.id,
          path: q.path,
          codeRoot:
            q.expectedPythonCodeRoot !== undefined
              ? q.expectedPythonCodeRoot
              : q.expectedCodeRoot,
          trellisRoot:
            q.expectedPythonTrellisRoot !== undefined
              ? q.expectedPythonTrellisRoot
              : q.expectedTrellisRoot,
          linked:
            q.expectedPythonIsLinkedWorktree !== undefined
              ? q.expectedPythonIsLinkedWorktree
              : q.expectedIsLinkedWorktree,
        });
      }
    }
    expect(actual.slice(cursor)).toEqual([
      {
        id: "real-git-dual-root",
        path: "wt-dual",
        codeRoot: "wt-dual",
        trellisRoot: "main-repo",
        linked: true,
      },
      {
        id: "real-git-dual-root",
        path: "wt-dual/Sources/Feature",
        codeRoot: "wt-dual",
        trellisRoot: "main-repo",
        linked: true,
      },
    ]);
  });

  it("hook-events-v1.json matches Trellis hook template contracts & schema", () => {
    const fixture = loadGolden<HookEventsGolden>("hook-events-v1.json");
    expect(fixture.stdoutPolicyCases.length).toBeGreaterThan(0);
    expect(fixture.classifyToolCases.length).toBeGreaterThan(0);
    expect(fixture.extractTaskDirCases.length).toBeGreaterThan(0);
    expect(fixture.timestampCases.length).toBeGreaterThan(0);
    // Verify shipped Antigravity guard hook emits fail-safe decision="ask" for PreToolUse.
    const agyGuardPath = path.join(
      REPO_ROOT,
      "packages/cli/src/templates/shared-hooks/guard-workflow-write.py",
    );
    const guardSource = fs.readFileSync(agyGuardPath, "utf8");
    expect(guardSource).toContain('"decision": "ask"');
    const agyEntry = fixture.stdoutPolicyCases.find(
      (c) => c.agent === "antigravity" && c.event === "PreToolUse",
    );
    expect(JSON.parse(agyEntry?.expected ?? "{}")).toEqual({ decision: "ask" });
  });

  it("workflow-selection-v1.json matches Python workflow_selection.py, config.py, and truncate_utf8", () => {
    const fixture = loadGolden<WorkflowSelectionGolden>(
      "workflow-selection-v1.json",
    );
    const injectHookPath = path.join(
      REPO_ROOT,
      "packages/cli/src/templates/shared-hooks/inject-subagent-context.py",
    );
    const pyScript = `
import importlib.util, io, json, sys, tempfile
from contextlib import redirect_stderr
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
from common.workflow_selection import workflow_md_for_task, resolve_workflow_selection_detail
from common.workflow_check import parse_workflow_capabilities
from common.config import get_context_injection_limits, get_spec_soft_max_chars
from common.io import write_json

spec = importlib.util.spec_from_file_location("inj", ${JSON.stringify(injectHookPath)})
inj = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inj)

fx = json.load(sys.stdin)
res = {"precedence": [], "budgets": [], "utf8": [], "capabilities": []}

for c in fx["precedenceCases"]:
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td).resolve()
        trellis = repo / ".trellis"
        (trellis / "workflows").mkdir(parents=True)
        for v in c["existingVariants"]:
            (trellis / "workflows" / f"{v}.md").write_text(f"# {v}\\n", encoding="utf-8")
        if c["hasGlobalWorkflow"]:
            (trellis / "workflow.md").write_text("# global\\n", encoding="utf-8")
        if c["developerWorkflow"]:
            (trellis / ".developer").write_text(f"name=dev\\nworkflow={c['developerWorkflow']}\\n", encoding="utf-8")
        (trellis / "config.yaml").write_text(c["configYaml"], encoding="utf-8")
        task_dir = trellis / "tasks" / "12-31-t"
        task_dir.mkdir(parents=True)
        tjson = {"id": "t", "name": "t", "title": "t", "status": "planning"}
        if c["taskWorkflow"]:
            tjson["workflow"] = c["taskWorkflow"]
        write_json(task_dir / "task.json", tjson)

        err = io.StringIO()
        with redirect_stderr(err):
            wf_id, _src, wf_path = resolve_workflow_selection_detail(repo, task_dir)
        rel = wf_path.relative_to(repo).as_posix()
        res["precedence"].append({
            "id": c["id"],
            "wfId": None if wf_id == "native" else wf_id,
            "sourcePath": rel,
            "warned": "Warning:" in err.getvalue(),
        })

for bc in fx["specBudgetCases"]:
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td).resolve()
        (repo / ".trellis").mkdir(parents=True)
        (repo / ".trellis" / "config.yaml").write_text(bc["configYaml"], encoding="utf-8")
        limits = get_context_injection_limits(repo)
        soft = get_spec_soft_max_chars(repo)
        res["budgets"].append({
            "id": bc["id"],
            "hard": limits["max_file_bytes"],
            "soft": soft,
        })

for uc in fx["utf8TruncationCases"]:
    res["utf8"].append({
        "id": uc["id"],
        "hex": inj.truncate_utf8(uc["input"].encode("utf-8"), uc["cap"]).hex(),
    })

for cap_case in fx["capabilityCases"]:
    caps = parse_workflow_capabilities(cap_case["markdown"])
    res["capabilities"].append({
        "id": cap_case["id"],
        "requireContextManifests": caps.require_context_manifests,
        "requireBranchOnArchive": caps.require_branch_on_archive,
        "subagents": caps.subagents,
    })

print(json.dumps(res))
`;
    const actual = runPyJson<{
      precedence: {
        id: string;
        wfId: string | null;
        sourcePath: string;
        warned: boolean;
      }[];
      budgets: { id: string; hard: number; soft: number }[];
      utf8: { id: string; hex: string }[];
      capabilities: {
        id: string;
        requireContextManifests: boolean;
        requireBranchOnArchive: boolean;
        subagents: boolean;
      }[];
    }>(pyScript, fixture);

    fixture.precedenceCases.forEach((c, idx) => {
      expect(actual.precedence[idx], c.id).toEqual({
        id: c.id,
        wfId: c.expectedId,
        sourcePath: c.expectedSourcePath,
        warned: c.expectWarning,
      });
    });
    fixture.specBudgetCases.forEach((bc, idx) => {
      expect(actual.budgets[idx], bc.id).toEqual({
        id: bc.id,
        hard: bc.expectedHardMaxBytes,
        soft: bc.expectedSoftMaxChars,
      });
    });
    fixture.utf8TruncationCases.forEach((uc, idx) => {
      expect(actual.utf8[idx]?.hex, uc.id).toBe(uc.expectedHex);
    });
    fixture.capabilityCases.forEach((cc, idx) => {
      expect(actual.capabilities[idx], `python capability ${cc.id}`).toEqual({
        id: cc.id,
        ...cc.expectedFrontmatterCapabilities,
      });
      const tsReport = validateWorkflowContent(cc.markdown);
      expect(tsReport.ok, `ts validateWorkflowContent ${cc.id}: ${JSON.stringify(tsReport.errors)}`).toBe(true);
      expect(
        {
          requireContextManifests: tsReport.capabilities.require_context_manifests,
          requireBranchOnArchive: tsReport.capabilities.require_branch_on_archive,
          subagents: tsReport.capabilities.subagents,
        },
        `ts capability ${cc.id}`,
      ).toEqual(cc.expectedFrontmatterCapabilities);
    });
  });

  it("task-lifecycle-v1.json matches core TS task helpers and Python task.py/tasks.py", () => {
    const fixture = loadGolden<TaskLifecycleGolden>("task-lifecycle-v1.json");
    expect([...KNOWN_TASK_STATUSES]).toEqual(fixture.knownStatuses);
    expect([...TERMINAL_TASK_STATUSES].sort()).toEqual(
      [...fixture.terminalStatuses].sort(),
    );

    for (const sc of fixture.startEligibilityCases) {
      expect(
        canStartTaskStatus(sc.status, sc.archived),
        `core canStartTaskStatus ${sc.id}`,
      ).toBe(sc.allowed);
      expect(
        isTerminalTaskStatus(sc.status),
        `core isTerminalTaskStatus ${sc.id}`,
      ).toBe(fixture.terminalStatuses.includes(sc.status));
    }

    for (const pc of fixture.phaseProjectionCases) {
      expect(inferTaskPhase(pc.status), `core inferTaskPhase ${pc.id}`).toBe(
        pc.expectedCorePhase,
      );
    }

    const pyScript = `
import argparse, io, json, os, sys, tempfile
from contextlib import redirect_stdout, redirect_stderr
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import task as task_cli
from common.tasks import is_terminal_task_status, can_start_task_status, children_progress
from common.io import write_json

fx = json.load(sys.stdin)
res = {"start": [], "progress": []}

for sc in fx["startEligibilityCases"]:
    with tempfile.TemporaryDirectory() as td:
        repo = Path(td).resolve()
        trellis = repo / ".trellis"
        tasks = trellis / "tasks"
        tasks.mkdir(parents=True)
        (trellis / "config.yaml").write_text("session_auto_commit: false\\n", encoding="utf-8")
        (trellis / "workflow.md").write_text("minimal stub\\n", encoding="utf-8")
        task_name = f"12-31-{sc['id']}"
        task_dir = (tasks / "archive" / "2026-12" / task_name) if sc["archived"] else (tasks / task_name)
        task_dir.mkdir(parents=True)
        write_json(task_dir / "task.json", {
            "id": sc["id"], "name": sc["id"], "title": sc["id"],
            "description": "d", "status": sc["status"], "assignee": "alice",
            "priority": "P2", "parent": None, "children": [], "subtasks": [],
        })
        prev_cwd = os.getcwd()
        prev_ctx = os.environ.get("TRELLIS_CONTEXT_ID")
        os.environ["TRELLIS_CONTEXT_ID"] = f"golden-{sc['id']}"
        os.chdir(repo)
        try:
            with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
                rc = task_cli.cmd_start(argparse.Namespace(
                    dir=str(task_dir), switch=False, allow_empty_context=True
                ))
        finally:
            os.chdir(prev_cwd)
            if prev_ctx is None:
                os.environ.pop("TRELLIS_CONTEXT_ID", None)
            else:
                os.environ["TRELLIS_CONTEXT_ID"] = prev_ctx
        after_status = json.loads((task_dir / "task.json").read_text(encoding="utf-8"))["status"]
        res["start"].append({
            "id": sc["id"],
            "helperTerminal": is_terminal_task_status(sc["status"]),
            "helperAllowed": can_start_task_status(sc["status"], archived=sc["archived"]),
            "rc": rc,
            "afterStatus": after_status,
        })

for cp in fx["childrenProgressCases"]:
    res["progress"].append({
        "id": cp["id"],
        "progress": children_progress(
            cp["children"],
            cp["activeStatuses"],
            archived_names=set(cp["archivedNames"]),
        ),
    })

print(json.dumps(res))
`;
    const actual = runPyJson<{
      start: {
        id: string;
        helperTerminal: boolean;
        helperAllowed: boolean;
        rc: number;
        afterStatus: string;
      }[];
      progress: { id: string; progress: string }[];
    }>(pyScript, fixture);

    fixture.startEligibilityCases.forEach((sc, idx) => {
      const got = actual.start[idx];
      expect(got?.helperTerminal, `py terminal ${sc.id}`).toBe(
        fixture.terminalStatuses.includes(sc.status),
      );
      expect(got?.helperAllowed, `py can_start ${sc.id}`).toBe(sc.allowed);
      expect(got?.rc, `py cmd_start rc ${sc.id}`).toBe(sc.allowed ? 0 : 1);
      if (sc.allowed && sc.expectedStatusAfterStart) {
        expect(got?.afterStatus, `py cmd_start status ${sc.id}`).toBe(
          sc.expectedStatusAfterStart,
        );
      } else {
        expect(got?.afterStatus, `py cmd_start unchanged ${sc.id}`).toBe(
          sc.status,
        );
      }
    });

    fixture.childrenProgressCases.forEach((cp, idx) => {
      expect(actual.progress[idx]?.progress, `py children_progress ${cp.id}`).toBe(
        ` [${cp.expectedCompleted}/${cp.expectedTotal} done]`,
      );
    });
  });
});

interface ChannelWorkerGolden {
  description: string;
  workerLifecycleCases: {
    id: string;
    events: ChannelEvent[];
    expectedWorkerId: string;
    expected: {
      lifecycle: string;
      terminal: boolean;
      activity: string;
      activeTurnId: string | null;
      idleSince: string | null;
      pendingMessageCount: number;
      reason: string | null;
      signal: string | null;
      error: string | null;
      exitCode: number | null;
      lastSeq: number;
    };
  }[];
  threadRenameCases: {
    id: string;
    events: ChannelEvent[];
    expectedThread: string;
    expectedTitle: string;
    expectedAliases: string[];
    expectedComments: number;
  }[];
  oversizedLogPreservationCase: {
    id: string;
    prefixEvents: ChannelEvent[];
    fillerCount: number;
    fillerPayloadBytes: number;
    tailEvents: ChannelEvent[];
    expected: {
      type: string;
      title: string;
      worker: {
        workerId: string;
        lifecycle: string;
        terminal: boolean;
        inboxPolicy: string;
        pendingMessageCount: number;
      };
      thread: {
        thread: string;
        title: string;
        aliases: string[];
        comments: number;
      };
    };
  };
}

describe("cross-repo golden contracts (schema-only)", () => {
  it("session-lifecycle-v1.json conforms to cross-repo session & focus contract schema", () => {
    const fixture = loadGolden<SessionLifecycleGolden>(
      "session-lifecycle-v1.json",
    );
    expect(fixture.staleGraceCases.length).toBeGreaterThanOrEqual(2);
    expect(fixture.sameSecondOrderingCases.length).toBeGreaterThanOrEqual(6);
    expect(fixture.statusDerivationCases.length).toBeGreaterThanOrEqual(6);
    expect(fixture.taskIdUpdateCases.length).toBeGreaterThanOrEqual(3);

    const validStatuses = new Set([
      "working",
      "waiting_permission",
      "waiting_question",
      "done",
      "failed",
      "stale",
      "idle",
    ]);
    const validOutcomes = new Set([
      "running",
      "succeeded",
      "failed",
      "waiting",
      "info",
    ]);

    for (const sc of fixture.staleGraceCases) {
      expect(sc.activeTimeoutSeconds).toBeGreaterThan(0);
      expect(sc.registeredTimeoutSeconds).toBeGreaterThan(0);
      if (sc.checks) {
        for (const chk of sc.checks) {
          if (chk.expectedStatus !== null) {
            expect(validStatuses.has(chk.expectedStatus), sc.id).toBe(true);
          }
          if (!chk.expectedRetained) {
            expect(chk.expectedStatus, sc.id).toBeNull();
          }
        }
      } else if (sc.expectedStatus !== undefined) {
        expect(validStatuses.has(sc.expectedStatus), sc.id).toBe(true);
      }
    }

    for (const oc of fixture.sameSecondOrderingCases) {
      expect(oc.firstEvent.timestamp).toBe(oc.secondEvent.timestamp);
      expect(validStatuses.has(oc.expectedStatus), oc.id).toBe(true);
    }

    for (const dc of fixture.statusDerivationCases) {
      expect(validStatuses.has(dc.expectedStatus), dc.id).toBe(true);
      expect(validOutcomes.has(dc.expectedOutcome), dc.id).toBe(true);
    }

    // Focus invariants: no split-brain urgent session, hold clock precedes release, strict anti-ping-pong.
    const fc = fixture.focusCases;
    expect(fc.holdClock.holdCheckNow).toBeLessThan(fc.holdClock.releaseCheckNow);
    expect(fc.holdClock.expectedHold).toBe(true);
    expect(fc.holdClock.expectedRelease).toBe(false);
    expect(fc.equalScoreAntiPingPong.expectedFocusedDir).toBe(
      fc.equalScoreAntiPingPong.currentDir,
    );
    expect(fc.urgentSessionNoSplitBrain.expectedFocusedTaskKey).toBeNull();
    expect(
      validStatuses.has(fc.urgentSessionNoSplitBrain.expectedStatus),
    ).toBe(true);
    for (const tp of fc.taskStatusPriority) {
      expect(validStatuses.has(tp.expectedStatus), tp.id).toBe(true);
    }
  });

  it("channel-worker-v1.json matches core reduceWorkerRegistry, reduceThreads & reduceChannelMetadata", () => {
    const fixture = loadGolden<ChannelWorkerGolden>("channel-worker-v1.json");
    expect(fixture.workerLifecycleCases.length).toBeGreaterThanOrEqual(11);

    for (const c of fixture.workerLifecycleCases) {
      const reg = reduceWorkerRegistry(c.events);
      const w = reg.workers.find((item) => item.workerId === c.expectedWorkerId);
      expect(w, `${c.id}: missing worker`).toBeDefined();
      expect(w?.lifecycle, `${c.id}: lifecycle`).toBe(c.expected.lifecycle);
      expect(w?.terminal, `${c.id}: terminal`).toBe(c.expected.terminal);
      expect(w?.activity, `${c.id}: activity`).toBe(c.expected.activity);
      expect(w?.activeTurnId ?? null, `${c.id}: activeTurnId`).toBe(
        c.expected.activeTurnId,
      );
      expect(w?.idleSince ?? null, `${c.id}: idleSince`).toBe(
        c.expected.idleSince,
      );
      expect(w?.pendingMessageCount, `${c.id}: pendingMessageCount`).toBe(
        c.expected.pendingMessageCount,
      );
      expect(w?.reason ?? null, `${c.id}: reason`).toBe(c.expected.reason);
      expect(w?.signal ?? null, `${c.id}: signal`).toBe(c.expected.signal);
      expect(w?.error ?? null, `${c.id}: error`).toBe(c.expected.error);
      expect(w?.exitCode ?? null, `${c.id}: exitCode`).toBe(
        c.expected.exitCode,
      );
      expect(w?.lastSeq, `${c.id}: lastSeq`).toBe(c.expected.lastSeq);
    }

    for (const tc of fixture.threadRenameCases) {
      const threads = reduceThreads(tc.events);
      expect(threads, `${tc.id}: thread count`).toHaveLength(1);
      expect(threads[0].thread, `${tc.id}: thread`).toBe(tc.expectedThread);
      expect(threads[0].title, `${tc.id}: title`).toBe(tc.expectedTitle);
      expect([...threads[0].aliases].sort(), `${tc.id}: aliases`).toEqual(
        [...tc.expectedAliases].sort(),
      );
      expect(threads[0].comments, `${tc.id}: comments`).toBe(
        tc.expectedComments,
      );
    }

    const big = fixture.oversizedLogPreservationCase;
    const fillerText = "x".repeat(big.fillerPayloadBytes);
    const filler: ChannelEvent[] = Array.from(
      { length: big.fillerCount },
      (_, i) =>
        ({
          seq: 6 + i,
          ts: "2026-12-31T10:05:00.000Z",
          kind: "progress",
          by: "long-lived",
          detail: { text: fillerText },
        }) as ChannelEvent,
    );
    const allEvents: ChannelEvent[] = [
      ...big.prefixEvents,
      ...filler,
      ...big.tailEvents,
    ];
    const meta = reduceChannelMetadata(allEvents);
    expect(meta.type, `${big.id}: type`).toBe(big.expected.type);
    expect(meta.title, `${big.id}: title`).toBe(big.expected.title);
    const reg = reduceWorkerRegistry(allEvents);
    const worker = reg.workers.find(
      (item) => item.workerId === big.expected.worker.workerId,
    );
    expect(worker, `${big.id}: worker`).toBeDefined();
    expect(worker).toMatchObject(big.expected.worker);
    const threads = reduceThreads(allEvents);
    const thread = threads.find(
      (item) => item.thread === big.expected.thread.thread,
    );
    expect(thread, `${big.id}: thread`).toBeDefined();
    expect(thread?.title, `${big.id}: thread.title`).toBe(
      big.expected.thread.title,
    );
    expect([...(thread?.aliases ?? [])].sort(), `${big.id}: thread.aliases`).toEqual(
      [...big.expected.thread.aliases].sort(),
    );
    expect(thread?.comments, `${big.id}: thread.comments`).toBe(
      big.expected.thread.comments,
    );
  });
});
