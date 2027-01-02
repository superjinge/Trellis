# Design — `04-python-git-and-session-context-pipeline`

- **Owning Modules & Locality**: `.trellis/scripts/common/{git,session_context,git_context}.py` (+ template twins).
- **Depth & Deletion Test**: `collect_git_status_and_branch` replaces 3 separate `git` invocations (`rev-parse --is-inside-work-tree`, `branch --show-current`, `status --porcelain` + duplicate `status --short`) with one deep helper parsed in one place, giving both root and polyrepo collection immediate **Leverage** (and reused by `09` if needed).
- **Python Compatibility**: Strictly Python 3.9+ (`from __future__ import annotations`, no runtime `isinstance(x, A | B)` unions).

## Technical Approach

1. **`collect_git_status_and_branch(cwd, *, timeout=2.0)`**:
   - Single `run_git(["status", "--porcelain=v1", "-b"], cwd=cwd, timeout=timeout)`.
   - Non-zero rc -> `(False, "", [])`.
   - Parse header line `## <branch>...` covering detached (`HEAD (no branch)` -> `"unknown"` / match caller), `No commits yet on <bname>`, `Initial commit on <bname>`, and normal `<bname>...<upstream> [ahead N]`.
   - Return `(True, branch, porcelain_lines)`.
2. **Concurrent `status` + `log`**:
   - Launch `collect_git_status_and_branch` and `run_git(["log", "--oneline", "-5"])` in parallel on 2 threads (wall clock = `max(status, log)` ≈ `25 ms` instead of `158 ms` serial).
   - For polyrepo packages (`len(pkgs) > 1`), fan out package repo probes across threads (no extra overhead when `len == 0`).
3. **Zero-Node Version Read**:
   - `exe = shutil.which("trellis")` -> `real = Path(exe).resolve()`.
   - Walk up `<= 4` parent dirs from `real` checking `package.json` where `name == "@mindfoldhq/trellis"` and read `version` (~0.08 ms vs 52 ms Node spawn!).
   - Fallback to original `subprocess.run(["trellis", "--version"])` only if missing (e.g. standalone compiled binary).
