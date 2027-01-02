/**
 * Verification tests for PEP 562 lazy imports in `common/__init__.py` and
 * `task.py`, plus `cmd_list` lazy archive scanning via `TaskDirectorySnapshot`.
 */

import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPO_ROOT = path.resolve(__dirname, "../../../..");
const DOGFOOD_SCRIPTS = path.join(REPO_ROOT, ".trellis/scripts");
const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);

function findPython(): string | null {
  for (const cmd of process.platform === "win32"
    ? ["py", "python"]
    : ["python3", "python"]) {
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

function runPyJson<T>(script: string, input?: unknown): T {
  if (!PYTHON) throw new Error("python unavailable");
  const out = execFileSync(PYTHON, ["-c", script], {
    input: input === undefined ? undefined : JSON.stringify(input),
    encoding: "utf8",
  });
  return JSON.parse(out) as T;
}

describe("PEP 562 lazy imports (common/__init__.py & task.py)", () => {
  it("keeps dogfood and template twins byte-identical", () => {
    for (const rel of ["common/__init__.py", "task.py"]) {
      const dogfood = fs.readFileSync(path.join(DOGFOOD_SCRIPTS, rel));
      const template = fs.readFileSync(path.join(TEMPLATE_SCRIPTS, rel));
      expect(dogfood.equals(template), `${rel} twin parity`).toBe(true);
    }
  });

  it.skipIf(!PYTHON)(
    "import common and lightweight submodule imports stay free of heavy modules",
    () => {
      const result = runPyJson<{
        afterCommon: string[];
        afterLog: string[];
        afterConfigureEncoding: string[];
        hasRuntimeTyping: boolean;
      }>(`
import json, subprocess, sys

scripts = ${JSON.stringify(TEMPLATE_SCRIPTS)}
heavy = [
    "common.paths",
    "common.active_task",
    "subprocess",
    "tempfile",
    "urllib.parse",
    "dataclasses",
    "importlib",
    "typing",
]

def probe(stmt):
    code = (
        f"import json, sys; sys.path.insert(0, {scripts!r}); {stmt}; "
        f"print(json.dumps(sorted(m for m in {heavy!r} if m in sys.modules)))"
    )
    out = subprocess.check_output([sys.executable, "-c", code], text=True)
    return json.loads(out)

after_common = probe("import common")
after_log = probe("from common import log")
after_cfg = probe("from common import configure_encoding")
print(json.dumps({
    "afterCommon": after_common,
    "afterLog": after_log,
    "afterConfigureEncoding": after_cfg,
    "hasRuntimeTyping": "typing" in after_common,
}))
`);
      expect(result.afterCommon).toEqual([]);
      expect(result.afterLog).toEqual([]);
      expect(result.afterConfigureEncoding).toEqual([]);
      expect(result.hasRuntimeTyping).toBe(false);
    },
  );

  it.skipIf(!PYTHON)(
    "resolves every export in _PATHS_EXPORTS and _ACTIVE_TASK_EXPORTS and rejects unknowns",
    () => {
      const result = runPyJson<{
        pathsCount: number;
        activeCount: number;
        pathsMismatches: string[];
        activeMismatches: string[];
        activeLoadedAfterPathsOnly: boolean;
        missingFromDir: string[];
        unknownRaised: boolean;
      }>(`
import json, sys
sys.path.insert(0, ${JSON.stringify(TEMPLATE_SCRIPTS)})
import common
from common import paths as common_paths

paths_exports = list(common._PATHS_EXPORTS)
active_exports = list(common._ACTIVE_TASK_EXPORTS)
paths_mismatches = [
    name for name in paths_exports if getattr(common, name) is not getattr(common_paths, name)
]
active_loaded_after_paths = "common.active_task" in sys.modules

from common import active_task as common_active
active_mismatches = [
    name for name in active_exports if getattr(common, name) is not getattr(common_active, name)
]

dir_set = set(dir(common))
missing_from_dir = [
    name for name in ["configure_encoding", *paths_exports, *active_exports]
    if name not in dir_set
]

unknown_raised = False
try:
    getattr(common, "definitely_not_a_real_common_export")
except AttributeError:
    unknown_raised = True

print(json.dumps({
    "pathsCount": len(paths_exports),
    "activeCount": len(active_exports),
    "pathsMismatches": paths_mismatches,
    "activeMismatches": active_mismatches,
    "activeLoadedAfterPathsOnly": active_loaded_after_paths,
    "missingFromDir": missing_from_dir,
    "unknownRaised": unknown_raised,
}))
`);
      expect(result.pathsCount).toBe(32);
      expect(result.activeCount).toBe(5);
      expect(result.pathsMismatches).toEqual([]);
      expect(result.activeMismatches).toEqual([]);
      expect(result.activeLoadedAfterPathsOnly).toBe(false);
      expect(result.missingFromDir).toEqual([]);
      expect(result.unknownRaised).toBe(true);
    },
  );

  it.skipIf(!PYTHON)(
    "task.py --help avoids loading spec_check, workflow_check, task_store, and git",
    () => {
      if (!PYTHON) throw new Error("python unavailable");
      const r = spawnSync(
        PYTHON,
        ["-X", "importtime", path.join(TEMPLATE_SCRIPTS, "task.py"), "--help"],
        { encoding: "utf8" },
      );
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("Task Management Script");

      const importedCommon = r.stderr
        .split(/\r?\n/)
        .filter((ln) => ln.includes("import time:") && ln.includes("common"))
        .map((ln) => ln.split("|").at(-1)?.trim() ?? "");

      expect(importedCommon).not.toContain("common.spec_check");
      expect(importedCommon).not.toContain("common.workflow_check");
      expect(importedCommon).not.toContain("common.task_store");
      expect(importedCommon).not.toContain("common.git");
      expect(importedCommon).not.toContain("common.paths");
      expect(importedCommon).not.toContain("common.active_task");
      expect(importedCommon).toContain("common.log");
    },
  );

  it.skipIf(!PYTHON)(
    "external import task as task_cli exposes all cmd_* and re-exported helpers",
    () => {
      const result = runPyJson<{
        exportCount: number;
        mismatches: string[];
        missingFromDir: string[];
        localCmdsMissing: string[];
        unknownRaised: boolean;
      }>(`
import importlib, json, sys
sys.path.insert(0, ${JSON.stringify(TEMPLATE_SCRIPTS)})
import task as task_cli

lazy = dict(task_cli._LAZY_EXPORTS)
mismatches = []
for name, (mod_name, attr_name) in lazy.items():
    mod = importlib.import_module(mod_name)
    if getattr(task_cli, name) is not getattr(mod, attr_name):
        mismatches.append(name)

dir_set = set(dir(task_cli))
missing_from_dir = [name for name in lazy if name not in dir_set]
local_cmds = [
    "cmd_start",
    "cmd_current",
    "cmd_finish",
    "cmd_workflow",
    "cmd_list",
    "cmd_list_archive",
]
local_missing = [name for name in local_cmds if not callable(getattr(task_cli, name, None))]

unknown_raised = False
try:
    getattr(task_cli, "cmd_does_not_exist")
except AttributeError:
    unknown_raised = True

print(json.dumps({
    "exportCount": len(lazy),
    "mismatches": mismatches,
    "missingFromDir": missing_from_dir,
    "localCmdsMissing": local_missing,
    "unknownRaised": unknown_raised,
}))
`);
      expect(result.exportCount).toBeGreaterThanOrEqual(45);
      expect(result.mismatches).toEqual([]);
      expect(result.missingFromDir).toEqual([]);
      expect(result.localCmdsMissing).toEqual([]);
      expect(result.unknownRaised).toBe(true);
    },
  );

  it.skipIf(!PYTHON)(
    "cmd_list uses build_task_snapshot and skips archive scan when no active task references an archived child",
    () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-lazy-list-"));
      try {
        const result = runPyJson<{
          activeOnlyCalls: number;
          activeOnlyJsonCalls: number;
          archivedChildCalls: number;
          archivedChildStatus: string;
          archivedChildText: string;
        }>(`
import argparse, io, json, os, sys
from contextlib import redirect_stdout
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(TEMPLATE_SCRIPTS)})
import task as task_cli
import common.tasks as tasks_mod

root = Path(${JSON.stringify(tmp)})
tdir = root / ".trellis" / "tasks"
arch = tdir / "archive" / "2026-12" / "12-01-done-child"
arch.mkdir(parents=True)
(root / ".trellis" / ".developer").write_text("name=alice\\n", encoding="utf-8")
(arch / "task.json").write_text(json.dumps({
    "id": "done-child", "name": "done-child", "title": "Done child",
    "status": "completed", "assignee": "alice", "priority": "P2",
    "parent": None, "children": [],
}), encoding="utf-8")

def write_task(name, data):
    d = tdir / name
    d.mkdir(parents=True, exist_ok=True)
    (d / "task.json").write_text(json.dumps(data), encoding="utf-8")

write_task("01-01-parent", {
    "id": "parent", "name": "parent", "title": "Parent",
    "status": "planning", "assignee": "alice", "priority": "P2",
    "parent": None, "children": ["01-01-active-child"],
})
write_task("01-01-active-child", {
    "id": "active-child", "name": "active-child", "title": "Active child",
    "status": "planning", "assignee": "alice", "priority": "P2",
    "parent": "01-01-parent", "children": [],
})

orig_scan = tasks_mod._scan_archive_index
calls = 0
def spy_scan(tasks_dir):
    global calls
    calls += 1
    return orig_scan(tasks_dir)

tasks_mod._scan_archive_index = spy_scan
prev = os.getcwd()
os.chdir(root)
try:
    calls = 0
    with redirect_stdout(io.StringIO()):
        assert task_cli.cmd_list(argparse.Namespace(mine=False, status=None, json=False)) == 0
    active_only_calls = calls

    calls = 0
    with redirect_stdout(io.StringIO()):
        assert task_cli.cmd_list(argparse.Namespace(mine=False, status=None, json=True)) == 0
    active_only_json_calls = calls

    # Now reference the archived child from the planning parent.
    write_task("01-01-parent", {
        "id": "parent", "name": "parent", "title": "Parent",
        "status": "planning", "assignee": "alice", "priority": "P2",
        "parent": None, "children": ["12-01-done-child"],
    })
    calls = 0
    buf_text = io.StringIO()
    with redirect_stdout(buf_text):
        assert task_cli.cmd_list(argparse.Namespace(mine=False, status=None, json=False)) == 0
    archived_child_calls = calls

    buf_json = io.StringIO()
    with redirect_stdout(buf_json):
        assert task_cli.cmd_list(argparse.Namespace(mine=False, status=None, json=True)) == 0
    parent_row = next(
        row for row in json.loads(buf_json.getvalue())["tasks"]
        if row["id"] == "parent"
    )
finally:
    os.chdir(prev)
    tasks_mod._scan_archive_index = orig_scan

print(json.dumps({
    "activeOnlyCalls": active_only_calls,
    "activeOnlyJsonCalls": active_only_json_calls,
    "archivedChildCalls": archived_child_calls,
    "archivedChildStatus": parent_row["display_status"],
    "archivedChildText": buf_text.getvalue(),
}))
`);
        expect(result.activeOnlyCalls).toBe(0);
        expect(result.activeOnlyJsonCalls).toBe(0);
        expect(result.archivedChildCalls).toBe(1);
        expect(result.archivedChildStatus).toBe("active");
        expect(result.archivedChildText).toContain("[1/1 done]");
        expect(result.archivedChildText).toContain("(active)");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );
});
