# Script Conventions — Cross-Platform Compatibility & Task Lifecycle Hooks

## Cross-Platform Compatibility

### Windows stdio Encoding (stdout, stderr, stdin)

On Windows, Python's stdout AND stdin default to the system code page (e.g. GBK/CP936, CP1252), breaking both printing non-ASCII and reading piped UTF-8 (`cat << EOF | python3 ...`).

- Centralize the fix in `common/__init__.py` (reconfigure `sys.stdout`, `sys.stderr`, and `sys.stdin` to `encoding="utf-8", errors="replace"` on `sys.platform == "win32"`, falling back to `io.TextIOWrapper(stream.detach(), ...)`).
- Never duplicate partial per-script encoding fixes; scripts importing `common` inherit all three streams automatically.

### CRITICAL: PEP 604 Annotations Require `from __future__ import annotations`

Every distributed Python template (`packages/cli/src/templates/**/*.py` — hooks and scripts) using PEP 604 union syntax (`str | None`, `dict | None`) in annotations MUST begin with `from __future__ import annotations` right after the module docstring.

**Why**: AI CLI hosts often spawn hooks with a minimal `PATH`, resolving `python3` to macOS system Python 3.9 even when the user's shell has 3.11+. Without the future import, `def f(x: str | None)` raises `TypeError` at def-time.

- Runtime union expressions (e.g. `isinstance(x, int | str)`) are **NOT** rescued by `from __future__ import annotations` — never use them in distributed templates.
- Audit before release across `packages/cli/src/templates/**/*.py` for any annotation containing `|` without `from __future__ import annotations`.

### Platform-Aware Commands & Paths

- Windows ignores shebangs; user-facing Python invocations (docstrings, help, errors) must use `{{PYTHON_CMD}}` or explicitly state "`python` on Windows, `python3` elsewhere".
- Use `pathlib.Path` instead of hardcoded `/` or `\` concatenation.

## Shared Hooks Runtime (`_hook_runtime.py`)

Shared helpers across `packages/cli/src/templates/shared-hooks/*.py` (`configure_windows_utf8`, `detect_platform`, `load_hook_input`, `is_usable_trellis_dir`, root/worktree discovery, `bootstrap_trellis_roots`, `resolve_active_task`, workflow health/selection checks) live exclusively in `_hook_runtime.py`:

- **Distribution**: `SHARED_HOOK_RUNTIME_FILE` (`_hook_runtime.py`) is bundled automatically by `getSharedHookScriptsForPlatform` whenever a platform declares at least one shared hook.
- **Lazy heavy imports**: Inside `_hook_runtime.py`, import `subprocess`, `queue`, and `threading` lazily inside functions so non-Trellis fast paths stay lean.
- **`CLAUDE_PROJECT_DIR` ordering**: `CLAUDE_PROJECT_DIR` MUST remain strictly the **last** key in `env_map` inside `detect_platform` (enforced by `packages/cli/test/contracts/spec-invariants.test.ts`).
- **Zero-duplicate & dogfood parity**: No duplicated top-level helper `def`s across hook files (excluding `main`; enforced by `packages/cli/test/templates/shared-hooks.test.ts`). Keep `.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, and `.codex/hooks/` synced with `packages/cli/src/templates/shared-hooks/` (skip Codex-specific `.codex/hooks/session-start.py`; enforced by `spec-invariants.test.ts`).

### Pre-Import Raw-Stdin Fast Exits (`PreToolUse` Hooks)

The 3 `PreToolUse` hooks — `guard-workflow-write.py`, `inject-shell-session-context.py`, and `inject-subagent-context.py` — run an `if __name__ == "__main__" and os.name != "nt":` fast-exit block **before** importing `json`, `re`, `pathlib`, or `_hook_runtime`:

1. **`TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1`**: Exit 0 immediately before heavy imports. On Antigravity (detected via `.agents`/`.agent`/`.gemini/config` in `argv[0]` or `realpath(argv[0])`), emit `{"decision": "ask"}\n` first.
2. **Non-blocking POSIX stdin read**: Use `select.select([fd], [], [], 0.2)` before reading `stdin.buffer` (UTF-8 with `"replace"`) so hosts with non-closing stdin (e.g. Kiro) never hang the hook.
3. **Keyword short-circuit**:
   - `guard-workflow-write.py`: skip unless `".trellis"` appears in raw stdin or `os.getcwd()`.
   - `inject-shell-session-context.py`: skip unless raw stdin mentions session scripts (`task.py`, `get_context.py`, `add_session.py`) or Antigravity git/python guard triggers.
   - `inject-subagent-context.py`: skip unless lowercased stdin contains `trellis-`, `swarm`, or `subagentstart`.
4. **Host-safe no-op envelopes on fast exit**:
   - Antigravity (fail-closed on `{}` in 1.4.1+/2.0): ALWAYS emit `{"decision": "ask"}\n`.
   - Cursor `beforeShellExecution` (`inject-shell-session-context.py` when top-level `"command"` is present without `"tool_input"`/`"toolInput"`/`"toolCall"`): emit `{"permission": "allow"}\n`.
   - Claude-shaped tool hosts: silent stdout, exit 0.
5. **Rewind on miss**: On a potential hit, replace `sys.stdin = io.StringIO(_pre_raw)` so downstream parsing reads the full payload unchanged.

### `inject-workflow-state.py` Marker-First Antigravity Fast Exit

After `bootstrap_trellis_roots` and `should_defer_global_hook`, `inject-workflow-state.py` skips repeat Antigravity `PreInvocation` turns **before** importing `common.paths`, reading `config.yaml`, parsing `workflow.md`, or resolving tasks:

- Read `_antigravity_turn_identity(data)` → `(conv_id, user_turn_step, last_user_input_hash)` (tail-bounded backward scan of `transcript.jsonl` for `USER_INPUT` step).
- Compute `_compute_antigravity_state_fingerprint(root, code_root=code_root)` (SHA-256 prefix over sorted `(rel_path, st_mtime_ns, st_size)` for `config.yaml`, `.developer`, `workflow.md`, and session/task files).
- If the cached marker matches all three (`stateFingerprint`, `userTurnStep`, `lastUserInputHash`), print `"{}"` and return `0` immediately.

## Task Lifecycle Hooks

API: `config.py:get_hooks(event, repo_root=None) -> list[str]`; `task_utils.py:run_task_hooks(event, task_json_path, repo_root)` with `HOOK_TIMEOUT_SECONDS = 60` and `HOOK_KILL_GRACE_SECONDS = 5`. Events: `after_create`, `after_start`, `after_finish`, `after_archive`.

### Trust Boundary

`.trellis/config.yaml` `hooks:` entries execute with `shell=True`, `cwd=repo_root`, and caller environment + `TASK_JSON_PATH=<abs path>` — treat PR edits to `config.yaml` like CI workflows.
- Never load hooks from unreviewed sources (fetched templates, caches, remote overrides).
- Never fire hooks on read-only commands (`list`, `current`).
- Timeouts and tree-kills are liveness guarantees, not security containment (a hook calling `setsid` escapes the group kill).

### Subprocess Execution, Tree-Kill & Diagnostics

- Spawn with `subprocess.Popen(..., shell=True, stdout=PIPE, stderr=PIPE, text=True, encoding="utf-8", errors="replace")` and `start_new_session=True` on POSIX.
- Wait with `proc.communicate(timeout=HOOK_TIMEOUT_SECONDS)` — captured pipes without timeout hang silently.
- On `TimeoutExpired`, call `_kill_hook_tree(proc)`:
  - POSIX: `os.killpg(os.getpgid(proc.pid), SIGKILL)` (guard `ProcessLookupError`/`PermissionError`), fallback `proc.kill()`.
  - Windows: `taskkill /F /T /PID <pid>` (best effort), fallback `proc.kill()`.
- Collect remaining output with bounded `proc.communicate(timeout=HOOK_KILL_GRACE_SECONDS)`; never collect unbounded post-kill output.
- Never block or fail the main task operation. Truncate output to `HOOK_OUTPUT_LIMIT`.
- Failure warnings to stderr MUST include:
  - Non-zero exit: event, command, exit code, `cwd`, captured stdout **and** stderr.
  - Timeout: event, command, timeout seconds, `cwd`, partial stdout/stderr.
  - Exception: event, command, exception type and message.
- Config validation: non-mapping `hooks` or scalar event value (e.g. `after_create: echo hi`) emits `[WARN]` and no-ops.
- Project hook scripts keep secrets in a gitignored local file (e.g. `.trellis/hooks.local.json`), never hardcoded.
