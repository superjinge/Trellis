# Child 04: Session Context — Collapse Serial Git Spawns & Zero-Node Version Probe

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `none`
- **Owned Files / Boundary**: `.trellis/scripts/common/session_context.py`, `.trellis/scripts/common/git_context.py`, `.trellis/scripts/common/git.py`, `packages/cli/src/templates/trellis/scripts/common/session_context.py`, `packages/cli/src/templates/trellis/scripts/common/git_context.py`, `packages/cli/src/templates/trellis/scripts/common/git.py`, `packages/cli/test/scripts/session-context-perf.test.ts`
- **Interfaces — Produces**:
  - `.trellis/scripts/common/git.py` (and `packages/cli/src/templates/trellis/scripts/common/git.py`):
    - `def collect_git_status_and_branch(cwd: Path, *, timeout: float = 2.0) -> tuple[bool, str, list[str]]`
  - `.trellis/scripts/common/session_context.py` (and template twin):
    - Preserves `get_context_text(repo_root: Path | None = None) -> str`
    - Preserves `get_context_json(repo_root: Path | None = None) -> dict`
    - Preserves `get_update_hint(repo_root: Path, context_key: str | None = None) -> str | None`
- **Interfaces — Consumes**: `none`
- **Observable Verification**:
  - `python3 ./.trellis/scripts/get_context.py && pnpm --filter @mindfoldhq/trellis test test/contracts/spec-invariants.test.ts`

## Trellis Channel Coordination

- **Worker handle**: `--as 04-python-git-and-session-context-pipeline`
- **Forum threads**: `contracts-python-hooks`, `benchmarks-ledger` on `perf-elevation-board`
- **Publish on completion**: post verified Contract C-05 signatures & `get_context.py` `cProfile` before/after breakdown to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (`python3 -c pass` = `27.27 ms`, single `git status -b` = `~24 ms`).
- **Baseline (`E-04`)**: `get_context.py` = `349.51 ms` (`cProfile`: `_collect_root_git_info` spawns 5 serial `git` subprocesses = `158 ms`, `_fetch_trellis_version_output` spawns Node `trellis --version` = `52 ms`, polyrepo scans spawn `3 * K` serial `git` processes).
- **Target**: `get_context.py` `< 85 ms` (>4x), zero Node subprocess spawn, root git collection in `<= 2` concurrent subprocesses (`~26 ms`).

## Requirements

1. Add `collect_git_status_and_branch(cwd, *, timeout=2.0) -> tuple[bool, str, list[str]]` in `common/git.py` (both dogfood and template twin) invoking `git status --porcelain=v1 -b` once and parsing `(is_repo, branch_name, status_lines)` — handling detached HEAD, unborn branches (`No commits yet on ...`), initial commits, and non-Git dirs identically to existing semantics.
2. Refactor `_collect_root_git_info` and `_collect_git_repo_info` to call `collect_git_status_and_branch` and execute `status` + `git log --oneline -5` concurrently (via `concurrent.futures.ThreadPoolExecutor`, capped to repository count, and parallelizing polyrepo package repos).
3. Replace `_fetch_trellis_version_output`'s Node `trellis --version` subprocess spawn with direct filesystem resolution of the `trellis` executable via `shutil.which("trellis")` + symlink realpath -> sibling `package.json` `"version"` field (falling back to subprocess only if `package.json` cannot be resolved/parsed).
4. Keep `.trellis/scripts/common/{git,git_context,session_context}.py` byte-identical to `packages/cli/src/templates/trellis/scripts/common/*` so `spec-invariants.test.ts` stays green.

## Acceptance Criteria

- `get_context.py` completes in `< 85 ms` (report median of 5 runs and `cProfile` breakdown).
- JSON (`get_context_json`) and text (`get_context_text`) outputs match baseline semantically across clean, dirty, detached, unborn, non-Git, and polyrepo fixtures.
- Zero `node` / `trellis --version` subprocess spawned when `shutil.which("trellis")` resolves to a standard npm/pnpm install.
- `packages/cli/test/contracts/spec-invariants.test.ts` passes.

## Out of Scope

- Editing `spec_check.py` (owned by `05`), `shared-hooks/*.py` (owned by `09`), or `task_store.py` (owned by `10`).
