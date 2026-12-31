"""Hypothesis property tests for UTF-8 truncation and path containment invariants
across Trellis's shipped Python scripts and shared hooks."""

from __future__ import annotations

import importlib.util
import os
import sys
import tempfile
from pathlib import Path

from hypothesis import given, settings, strategies as st

REPO_ROOT = Path(__file__).resolve().parents[5]
SCRIPTS_DIR = REPO_ROOT / "packages" / "cli" / "src" / "templates" / "trellis" / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from common.active_task import resolve_task_ref as active_resolve_task_ref  # noqa: E402
from common.context_roots import (  # noqa: E402
    discover_skill_file,
    is_real_path_contained,
    resolve_allowed_context_roots,
    resolve_context_path,
)
from common.paths import resolve_task_ref as paths_resolve_task_ref  # noqa: E402
from common.task_utils import is_within_tasks_dir, resolve_task_dir  # noqa: E402

_INJECT_HOOK = (
    REPO_ROOT
    / "packages"
    / "cli"
    / "src"
    / "templates"
    / "shared-hooks"
    / "inject-subagent-context.py"
)
_spec = importlib.util.spec_from_file_location("inject_subagent_context", _INJECT_HOOK)
assert _spec is not None and _spec.loader is not None
_inj_mod = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_inj_mod)
truncate_utf8 = _inj_mod.truncate_utf8


@settings(max_examples=200, derandomize=True, deadline=None)
@given(
    text=st.text(
        alphabet=st.characters(blacklist_categories=("Cs",)),
        max_size=120,
    ),
    cap=st.integers(min_value=-10, max_value=512),
)
def test_truncate_utf8_maximality_and_validity(text: str, cap: int) -> None:
    data = text.encode("utf-8")
    result = truncate_utf8(data, cap)
    if cap <= 0 or len(data) <= cap:
        assert result == data
        return
    assert len(result) <= cap
    assert data.startswith(result)
    result.decode("utf-8", errors="strict")
    for k in range(len(result) + 1, cap + 1):
        try:
            data[:k].decode("utf-8", errors="strict")
        except UnicodeDecodeError:
            continue
        raise AssertionError(f"Non-maximal truncation: prefix length {k} was valid")
    assert truncate_utf8(result, cap) == result


@settings(max_examples=150, derandomize=True, deadline=None)
@given(raw=st.binary(max_size=64), cap=st.integers(min_value=-5, max_value=80))
def test_truncate_utf8_never_crashes_on_arbitrary_bytes(raw: bytes, cap: int) -> None:
    result = truncate_utf8(raw, cap)
    if cap <= 0 or len(raw) <= cap:
        assert result == raw
    else:
        assert len(result) <= cap
        assert raw.startswith(result)


_FUZZ_PATHS = st.one_of(
    st.sampled_from(
        [
            "",
            ".",
            "..",
            "../repo-evil/secret.txt",
            "../../etc/passwd",
            "escape.md",
            "broken-escape.md",
            "tasks-sym-escape",
            ".trellis/tasks/../../repo-evil/secret.txt",
            ".trellis/tasks/01-01-sym-escape/secret.txt",
            ".trellis/tasks/archive/2026-12/01-01-old",
            "archive",
            "foo\x00bar",
            "\x00",
            "~/../../etc/passwd",
            "..\\repo-evil\\secret.txt",
            "01-01-ok",
        ]
    ),
    st.text(max_size=40).map(lambda s: f"../{s}"),
    st.text(max_size=40).map(lambda s: f"{s}\x00evil"),
)


def test_path_containment_and_nul_rejection_across_all_resolvers() -> None:
    with tempfile.TemporaryDirectory(prefix="trellis-contain-pbt-") as td:
        base = Path(td).resolve()
        repo = base / "repo"
        sibling = base / "repo-evil"
        (repo / ".trellis" / "tasks" / "01-01-ok").mkdir(parents=True)
        (repo / ".trellis" / "tasks" / "archive" / "2026-12" / "01-01-old").mkdir(
            parents=True
        )
        (sibling / "secret.txt").parent.mkdir(parents=True)
        (sibling / "secret.txt").write_text("SECRET", encoding="utf-8")

        os.symlink(sibling, repo / ".trellis" / "tasks" / "01-01-sym-escape")
        os.symlink(sibling / "secret.txt", repo / "escape.md")
        os.symlink(sibling / "does-not-exist.md", repo / "broken-escape.md")

        # Also test a valid symlinked .trellis workflow dir pointing outside repo.
        linked_repo = base / "linked-repo"
        external_trellis = base / "shared-trellis"
        (linked_repo).mkdir()
        (external_trellis / "tasks" / "01-01-shared").mkdir(parents=True)
        os.symlink(external_trellis, linked_repo / ".trellis")

        allowed_roots = resolve_allowed_context_roots(
            repo, repo, include_global_skills=False
        )
        tasks_real = (repo / ".trellis" / "tasks").resolve()

        @settings(max_examples=120, derandomize=True, deadline=None)
        @given(raw=_FUZZ_PATHS)
        def _check(raw: str) -> None:
            cand, err = resolve_context_path(
                raw, repo, repo, allowed_roots=allowed_roots
            )
            if cand is not None:
                assert "\x00" not in raw
                assert is_real_path_contained(os.path.realpath(str(cand)), allowed_roots)
            else:
                assert err is not None

            for resolver in (paths_resolve_task_ref, active_resolve_task_ref):
                resolved = resolver(raw, repo)
                if resolved is not None:
                    assert "\x00" not in raw
                    resolved_real = resolved.resolve()
                    assert repo.resolve() in (resolved_real, *resolved_real.parents)

            task_dir = resolve_task_dir(raw, repo)
            if task_dir is not None:
                assert "\x00" not in raw
                task_real = task_dir.resolve()
                assert tasks_real in task_real.parents
                if task_real.parent == tasks_real:
                    assert is_within_tasks_dir(task_dir, repo) == (
                        task_real.name != "archive"
                    )

            assert discover_skill_file(
                raw, repo, repo, allowed_roots=allowed_roots
            ) is None

        _check()

        # Symlinked .trellis task stays accessible via lexical in-repo path.
        shared_dir = resolve_task_dir("01-01-shared", linked_repo)
        assert shared_dir is not None
        assert str(shared_dir).endswith("/linked-repo/.trellis/tasks/01-01-shared")
        assert is_within_tasks_dir(shared_dir, linked_repo) is True
        # Symlink escaping sibling store is still rejected.
        os.symlink(sibling, external_trellis / "tasks" / "01-01-escape")
        assert resolve_task_dir("01-01-escape", linked_repo) is None
