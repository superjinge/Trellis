"""Stateful Hypothesis PBT for Trellis task hierarchy DAG & lifecycle invariants."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import sys
import tempfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from hypothesis import given, settings, strategies as st
from hypothesis.stateful import RuleBasedStateMachine, invariant, rule

REPO_ROOT = Path(__file__).resolve().parents[5]
SCRIPTS_DIR = REPO_ROOT / "packages" / "cli" / "src" / "templates" / "trellis" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import task as task_cli  # noqa: E402
from common import task_store  # noqa: E402
from common.io import write_json  # noqa: E402
from common.tasks import (
    TERMINAL_TASK_STATUSES,
    children_progress,
    display_task_status,
    get_archived_task_names,
    iter_active_tasks,
)  # noqa: E402


def _run_silent(fn, args: argparse.Namespace) -> tuple[int, str, str]:
    out_buf = io.StringIO()
    err_buf = io.StringIO()
    with redirect_stdout(out_buf), redirect_stderr(err_buf):
        rc = fn(args)
    return rc, out_buf.getvalue(), err_buf.getvalue()


def _parse_list_task_names(text: str) -> list[str]:
    return [
        m.group(1)
        for m in re.finditer(r"^[ \t]*- ([^/\r\n]+)/", text, flags=re.MULTILINE)
    ]


class TaskHierarchyMachine(RuleBasedStateMachine):
    """Drives random task lifecycle commands and checks graph & list invariants."""

    def __init__(self) -> None:
        super().__init__()
        self._tmp = tempfile.mkdtemp(prefix="trellis-hier-pbt-")
        self._prev_cwd = os.getcwd()
        self.repo = Path(self._tmp)
        (self.repo / ".trellis" / "tasks" / "archive").mkdir(parents=True)
        (self.repo / ".trellis" / "config.yaml").write_text(
            "session_auto_commit: false\n", encoding="utf-8"
        )
        (self.repo / ".trellis" / ".developer").write_text(
            "name=alice\n", encoding="utf-8"
        )
        os.chdir(self.repo)
        self._counter = 0
        self.active_dirs: list[str] = []
        self.archived_dirs: set[str] = set()

    def teardown(self) -> None:
        os.chdir(self._prev_cwd)
        shutil.rmtree(self._tmp, ignore_errors=True)

    @property
    def tasks_dir(self) -> Path:
        return self.repo / ".trellis" / "tasks"

    def _next_slug(self, base: str) -> str:
        self._counter += 1
        return f"{base}-{self._counter}"

    @rule(
        assignee=st.sampled_from(["alice", "bob"]),
        parent_idx=st.one_of(st.none(), st.integers(min_value=0, max_value=6)),
    )
    def create_task(self, assignee: str, parent_idx: int | None) -> None:
        if len(self.active_dirs) >= 7:
            return
        slug = self._next_slug("t")
        parent = (
            self.active_dirs[parent_idx % len(self.active_dirs)]
            if parent_idx is not None and self.active_dirs
            else None
        )
        args = argparse.Namespace(
            title=f"Task {slug}",
            description=f"Description for {slug}",
            slug=slug,
            assignee=assignee,
            priority="P2",
            parent=parent,
            package=None,
            base_branch="main",
            worktree=None,
            meta=None,
            no_start=True,
            force=False,
            workflow=None,
        )
        rc, out, _ = _run_silent(task_store.cmd_create, args)
        assert rc == 0
        dir_name = out.strip().splitlines()[-1].split("/")[-1]
        self.active_dirs.append(dir_name)

    @rule(
        p_idx=st.integers(min_value=0, max_value=10),
        c_idx=st.integers(min_value=0, max_value=10),
    )
    def add_subtask(self, p_idx: int, c_idx: int) -> None:
        if not self.active_dirs:
            return
        parent = self.active_dirs[p_idx % len(self.active_dirs)]
        child = self.active_dirs[c_idx % len(self.active_dirs)]
        # Intentionally allow self-link and cycle attempts to verify rejection.
        args = argparse.Namespace(parent_dir=parent, child_dir=child)
        rc, _, _ = _run_silent(task_store.cmd_add_subtask, args)
        if parent == child:
            assert rc == 1

    @rule(
        p_idx=st.integers(min_value=0, max_value=10),
        c_idx=st.integers(min_value=0, max_value=10),
    )
    def remove_subtask(self, p_idx: int, c_idx: int) -> None:
        if not self.active_dirs:
            return
        parent = self.active_dirs[p_idx % len(self.active_dirs)]
        child = self.active_dirs[c_idx % len(self.active_dirs)]
        args = argparse.Namespace(parent_dir=parent, child_dir=child)
        _run_silent(task_store.cmd_remove_subtask, args)

    @rule(
        idx=st.integers(min_value=0, max_value=10),
        status=st.sampled_from(["planning", "in_progress", "review", "completed"]),
    )
    def set_status(self, idx: int, status: str) -> None:
        if not self.active_dirs:
            return
        dir_name = self.active_dirs[idx % len(self.active_dirs)]
        json_path = self.tasks_dir / dir_name / "task.json"
        data = json.loads(json_path.read_text(encoding="utf-8"))
        data["status"] = status
        assert write_json(json_path, data)

    @rule(idx=st.integers(min_value=0, max_value=10))
    def rename_task(self, idx: int) -> None:
        if not self.active_dirs:
            return
        old_name = self.active_dirs[idx % len(self.active_dirs)]
        new_slug = self._next_slug("r")
        args = argparse.Namespace(name=old_name, new_slug=new_slug, dry_run=False)
        rc, _, _ = _run_silent(task_store.cmd_rename, args)
        if rc == 0:
            prefix = old_name[:5]
            new_name = f"{prefix}-{new_slug}"
            self.active_dirs = [new_name if d == old_name else d for d in self.active_dirs]

    @rule(idx=st.integers(min_value=0, max_value=10))
    def archive_task(self, idx: int) -> None:
        if not self.active_dirs:
            return
        dir_name = self.active_dirs[idx % len(self.active_dirs)]
        args = argparse.Namespace(
            name=dir_name,
            no_commit=True,
            skip_branch_validation=True,
        )
        rc, _, _ = _run_silent(task_store.cmd_archive, args)
        if rc == 0:
            self.active_dirs.remove(dir_name)
            self.archived_dirs.add(dir_name)

    @invariant()
    def graph_and_list_invariants(self) -> None:
        tasks = {t.dir_name: t for t in iter_active_tasks(self.tasks_dir)}
        assert set(tasks.keys()) == set(self.active_dirs)

        # 1. Acyclicity & no self-parent.
        for name, info in tasks.items():
            seen: set[str] = set()
            cur: str | None = name
            while cur is not None and cur in tasks:
                assert cur not in seen, f"Cycle detected at {cur}"
                seen.add(cur)
                cur = tasks[cur].parent

        # 2. Bidirectional parent <-> children symmetry across active tasks.
        for name, info in tasks.items():
            if info.parent and info.parent in tasks:
                assert name in tasks[info.parent].children, (
                    f"{name}.parent={info.parent} missing from parent.children"
                )
            for child in info.children:
                if child in tasks:
                    assert tasks[child].parent == name, (
                        f"{name}.children contains {child} but child.parent={tasks[child].parent}"
                    )

        # 3. No active child points to an archived parent.
        archived_names = get_archived_task_names(self.tasks_dir)
        assert archived_names == self.archived_dirs
        for name, info in tasks.items():
            if info.parent:
                assert info.parent not in archived_names, (
                    f"Active task {name} still points to archived parent {info.parent}"
                )

        # 4. display_task_status & children_progress parity invariants.
        statuses = {n: t.status for n, t in tasks.items()}
        for name, info in tasks.items():
            actual_display = display_task_status(
                info, statuses, archived_names=archived_names
            )
            if info.status == "planning" and any(
                (c in statuses and statuses[c] != "planning")
                or c in archived_names
                for c in info.children
            ):
                assert actual_display == "active"
            else:
                assert actual_display == info.status

            actual_progress = children_progress(
                info.children, statuses, archived_names=archived_names
            )
            if not info.children:
                assert actual_progress == ""
            else:
                expected_done = sum(
                    1
                    for c in info.children
                    if c in archived_names or statuses.get(c) in TERMINAL_TASK_STATUSES
                )
                assert actual_progress == f" [{expected_done}/{len(info.children)} done]"

        # 5. cmd_list text output count == --json count and preserves descendants.
        filter_combos = [
            (False, None),
            (True, None),
            (False, "in_progress"),
            (True, "planning"),
        ]
        for mine, status in filter_combos:
            args_text = argparse.Namespace(mine=mine, status=status, json=False)
            args_json = argparse.Namespace(mine=mine, status=status, json=True)
            rc_t, out_t, _ = _run_silent(task_cli.cmd_list, args_text)
            rc_j, out_j, _ = _run_silent(task_cli.cmd_list, args_json)
            assert rc_t == 0 and rc_j == 0
            text_names = _parse_list_task_names(out_t)
            json_data = json.loads(out_j)["tasks"]
            json_names = [item["dir"].split("/")[-1] for item in json_data]
            assert len(text_names) == len(set(text_names))
            assert sorted(text_names) == sorted(json_names)
            assert f"Total: {len(json_names)} task(s)" in out_t


TestTaskHierarchy = TaskHierarchyMachine.TestCase
TestTaskHierarchy.settings = settings(
    max_examples=20,
    stateful_step_count=18,
    derandomize=True,
    deadline=None,
)


@settings(max_examples=10, derandomize=True, deadline=None)
@given(cycle_size=st.integers(min_value=1, max_value=5))
def test_cmd_list_handles_hand_corrupted_cycles_without_loss_or_recursion_error(
    cycle_size: int,
) -> None:
    """Hand-edited cycles must terminate cleanly and list every task exactly once."""
    with tempfile.TemporaryDirectory(prefix="trellis-cycle-pbt-") as td:
        repo = Path(td)
        tasks_dir = repo / ".trellis" / "tasks"
        tasks_dir.mkdir(parents=True)
        (repo / ".trellis" / ".developer").write_text("name=alice\n", encoding="utf-8")

        names = [f"12-01-node-{i}" for i in range(cycle_size)]
        for i, name in enumerate(names):
            nxt = names[(i + 1) % cycle_size]
            prv = names[(i - 1) % cycle_size]
            d = tasks_dir / name
            d.mkdir()
            write_json(
                d / "task.json",
                {
                    "id": name,
                    "name": name,
                    "title": name,
                    "description": "cycle node",
                    "status": "planning",
                    "assignee": "alice",
                    "priority": "P2",
                    "parent": prv,
                    "children": [nxt],
                    "subtasks": [],
                },
            )

        prev_cwd = os.getcwd()
        os.chdir(repo)
        try:
            rc_t, out_t, _ = _run_silent(
                task_cli.cmd_list,
                argparse.Namespace(mine=False, status=None, json=False),
            )
            rc_j, out_j, _ = _run_silent(
                task_cli.cmd_list,
                argparse.Namespace(mine=False, status=None, json=True),
            )
        finally:
            os.chdir(prev_cwd)

        assert rc_t == 0 and rc_j == 0
        text_names = _parse_list_task_names(out_t)
        json_names = [item["dir"].split("/")[-1] for item in json.loads(out_j)["tasks"]]
        assert sorted(text_names) == sorted(names)
        assert sorted(json_names) == sorted(names)
        assert f"Total: {cycle_size} task(s)" in out_t


def test_children_progress_counts_archived_and_rejects_missing_refs() -> None:
    """Missing/typoed child refs count 0; archived & terminal active count 1."""
    statuses = {
        "c-plan": "planning",
        "c-prog": "in_progress",
        "c-comp": "completed",
        "c-done": "done",
    }
    archived = {"c-arch"}
    assert (
        children_progress(
            ["c-plan", "c-prog", "c-comp", "c-done", "c-arch", "c-typo"],
            statuses,
            archived_names=archived,
        )
        == " [3/6 done]"
    )
    assert children_progress(["c-typo"], {}, archived_names=set()) == " [0/1 done]"
    assert children_progress(["c-arch"], {}, archived_names=archived) == " [1/1 done]"
    assert children_progress([], statuses, archived_names=archived) == ""
    assert (
        children_progress(
            ["c-upper", "c-padded", "c-open"],
            {"c-upper": "Completed", "c-padded": " done ", "c-open": "planning"},
            archived_names=set(),
        )
        == " [2/3 done]"
    )
