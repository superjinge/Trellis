# Platform Integration — Planning Artifacts, Limits & Task Trees

## Planning Artifact and JSONL Context Contract

### Scope / Trigger

Task planning is artifact-driven:

- `prd.md` is created by `task.py create` and stores requirements, constraints, and acceptance criteria.
- `design.md` is required for complex tasks and stores technical design, boundaries, data flow, contracts, and tradeoffs.
- `implement.md` is required for complex tasks and stores execution order, checklist, validation commands, and rollback points.
- `implement.jsonl` / `check.jsonl` are spec and research manifests for implement/check context. They do not replace `implement.md`.

Lightweight tasks may be PRD-only. Complex tasks must have `prd.md`, `design.md`, and `implement.md` before `task.py start` moves the task into implementation.

### Lifecycle

1. **Create** — `task.py create` writes `task.json` with `status = planning`, creates the default `prd.md`, and creates empty `implement.jsonl` / `check.jsonl` when a sub-agent-capable platform is detected. Curation instructions are printed to the console, never written into the files.
2. **Plan** — AI updates `prd.md`. If the task is complex, AI also writes `design.md` and `implement.md`; if sub-agent/spec context is needed, AI curates jsonl entries.
3. **Review / start** — the user reviews the planning artifacts. `task.py start` is valid when the task's artifact gate is satisfied.
4. **Consume** — hook, prelude, Pi extension, and OpenCode plugin read context in the same order: jsonl entries, `prd.md`, `design.md` if present, `implement.md` if present.

### Signatures

**Placeholder row schema** (`{"_example": "..."}`) — written by Trellis versions before this contract change. `task.py validate` rejects it, matching PR preflight, which treats it as unresolved scaffolding. Remediation: delete the line, or replace it with a curated row.

**Curated row schema** (written by AI):

```json
{ "file": "<repo-relative-path>", "reason": "<one-line rationale>" }
```

Optional `type: "directory"` is supported for directory entries. Consumers ignore any other fields.

### Contracts

| Contract                  | Enforcer                                        | Behavior                                                                           |
| ------------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| Task creation             | `task_store.py`                                 | Always creates default `prd.md`; never auto-creates `design.md` or `implement.md`. |
| Lightweight planning gate | workflow-state / SessionStart / continue        | PRD-only is valid when the task is clearly small.                                  |
| Complex planning gate     | workflow-state / SessionStart / continue        | Requires `prd.md`, `design.md`, and `implement.md` before `task.py start`.         |
| Non-entry detection       | Every jsonl consumer                            | Row without a `file` key is treated as non-entry and skipped.                      |
| Empty-file tolerance      | hook / prelude / plugin readers                 | Missing or empty jsonl is tolerated; task artifacts still load.                    |
| Context order             | hook / prelude / Pi extension / OpenCode plugin | jsonl entries → `prd.md` → `design.md` if present → `implement.md` if present.     |
| Archived self-references  | `task_context.py` validation                    | Preserve JSONL bytes. For an archived task, remap only exact `.trellis/tasks/<same-task-name>/...` references into that archive copy. Other paths retain repo-root resolution. |

### Validation & Error Matrix

| Condition                                              | Behavior                                                                                              | Exit / Surface          |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------- | ----------------------- |
| `implement.jsonl` is empty (freshly created)           | `cmd_validate` reports 0 errors; `cmd_list_context` prints "(no curated entries yet)"                 | Exit 0                  |
| `implement.jsonl` holds a legacy `{"_example": …}` row | `cmd_validate` prints "Placeholder \`_example\` row …" with file, line, and remediation                | Exit 1                  |
| `implement.jsonl` entry points at non-existent file    | `cmd_validate` prints "File not found: …" per row                                                     | Exit 1                  |
| Archived self-reference exists in the archive copy     | Resolve inside `.trellis/tasks/archive/<year-month>/<same-task-name>/`; do not rewrite the manifest        | Exit 0                  |
| Archived self-reference is absent from the archive copy | Report it missing even if an active task with the same name has recreated the path                         | Exit 1                  |
| Archived self-reference traverses or follows a symlink outside the archive | Reject it as missing; never fall back to the historical active-task path                    | Exit 1                  |
| Lightweight task has only `prd.md`                     | Valid planning state; SessionStart / continue can ask for start review                                | No error                |
| Complex task is missing `design.md` or `implement.md`  | Stay in planning; ask user to complete missing planning artifacts                                     | Hook / command guidance |
| Sub-agent platform detected, but jsonl is missing      | Context readers fall back to task artifacts and warn where applicable                                 | No create failure       |

### Good / Base / Bad Cases

- **Good**: complex task has `prd.md`, `design.md`, `implement.md`, and curated jsonl manifests. Context consumers load jsonl entries first, then all three artifacts.
- **Good (archived)**: a moved task keeps its JSONL byte-for-byte; validation binds exact historical self-references to files or directories inside its archive copy while unrelated repository paths still resolve from the repository root.
- **Base**: lightweight task has only `prd.md`. SessionStart / continue treats this as a valid planning state and may ask for start review.
- **Bad**: complex task has only `prd.md` plus seed-only jsonl. SessionStart / continue must keep the task in planning; it must not treat jsonl file existence as implementation readiness.
- **Bad (archived)**: validation resolves a historical self-reference through a recreated active task, or accepts `..` / a symlink that escapes the archived task directory.

### Wrong vs Correct

#### Wrong

```python
def is_ready(task_dir: Path) -> bool:
    return (task_dir / "prd.md").is_file() and (task_dir / "implement.jsonl").is_file()
```

File existence alone cannot distinguish a lightweight PRD-only task from an incomplete complex task, and a seed-only jsonl manifest is not curated context.

#### Correct

```python
def planning_next_action(task_dir: Path, is_complex: bool, inline_mode: bool) -> str:
    if not (task_dir / "prd.md").is_file():
        return "write-prd"
    if is_complex and (
        not (task_dir / "design.md").is_file()
        or not (task_dir / "implement.md").is_file()
    ):
        return "complete-complex-artifacts"
    if not inline_mode and not has_curated_jsonl(task_dir):
        return "curate-jsonl"
    return "review-before-start"
```

The route depends on task intent, artifact presence, and execution mode. Missing optional artifacts are skipped for lightweight tasks, but complex tasks cannot enter implementation until their planning artifacts are complete.

For archived validation, resolving every JSONL path as `repo_root / file_path`
is wrong because a preserved self-reference points at the task's former active
location. Resolve only the exact same-task prefix against the archived task
directory, require its canonical target to stay within that directory, and
leave every unrelated path on normal repository-root resolution.

### Tests Required

- **Create behavior**: `task.py create` creates default `prd.md` and empty jsonl only on sub-agent-capable platforms, and prints the curation instructions to the console.
- **Consumer tolerance**: `inject-subagent-context.py` skips rows without a `file` key and still injects task artifacts.
- **Validate placeholder**: `task.py validate` passes for empty jsonl and fails with a remediation message for a legacy `{"_example": …}` row, in both active and archived tasks.
- **Validate archive binding**: cover archived self files and directories, unrelated paths, a missing archive copy with a recreated active task, traversal, symlink escape, and unchanged active-task behavior.
- **List-context empty**: `task.py list-context` prints "(no curated entries yet)" for an uncurated jsonl.
- **Artifact gates**: workflow-state, SessionStart, and continue distinguish PRD-only lightweight tasks from complex tasks that still need `design.md` / `implement.md`.

## Context Injection Limits Contract (`context_injection`)

### 1. Scope / Trigger

Sub-agent context injection (hook Python + Pi extension TS + OpenCode plugin)
caps how much task context is inlined into a sub-agent's first prompt. Added for
#441 (task `07-22-subagent-context-limits`). Any change to injection formatting,
caps, binary detection, or config keys MUST be applied to **all three**
implementations:

- `packages/cli/src/templates/shared-hooks/inject-subagent-context.py`
- `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt`
- `packages/cli/src/templates/opencode/lib/trellis-context.js`

### 2. Signatures

- Python: `common.config.get_context_injection_limits() -> dict[str, int]`,
  `truncate_utf8(data: bytes, cap: int) -> bytes`,
  `_is_binary_content(data: bytes) -> bool`
- TS: `readContextInjectionLimits(repoRoot: string)`, `truncateUtf8(buf: Buffer, cap: number)`
  (exported for tests via `loadExtensionInternals()` in `pi.test.ts`)
- OpenCode JS: `readContextInjectionLimits(repoRoot)`, `truncateUtf8(buf, cap)`,
  `materializeFile(basePath, filePath, reason, limits, budget)`

### 3. Contracts

`.trellis/config.yaml` section (ships commented in the template; defaults live in code):

```yaml
context_injection:
  max_file_bytes: 32768        # per implement.jsonl / check.jsonl referenced file
  max_artifact_bytes: 65536    # per task artifact (prd.md / design.md / implement.md)
  max_total_bytes: 131072      # whole payload; overflow degrades to index lines
```

- `0` disables that limit; negative / non-int → default + stderr warning.
- Notice strings (byte-frozen, identical in all three implementations):
  - truncation: `\n[Trellis: truncated at {cap} bytes — read {path} for the full content]`
  - degradation: `[Trellis: not inlined (total context limit reached) — {path} ({size} bytes): {reason}]`
  - binary reference: `[Trellis: not inlined (binary file) — {path} ({size} bytes): {reason}]`
- Artifact reasons: `Requirements document` / `Technical design document` / `Execution plan document`.
- Accounting: `=== path ===` headers and notices count toward `max_total_bytes`.
  Processing order unchanged: jsonl entries first, then prd → design → implement.md.
- Truncation is UTF-8-safe: back off over continuation bytes; drop an incomplete lead byte.
- JSONL-referenced files are classified from bytes, not extensions. A NUL byte
  or invalid UTF-8 marks the file as binary. Binary bytes are never decoded or
  inlined, including when `max_file_bytes` and `max_total_bytes` are `0`; only
  the binary-reference notice counts toward the total budget.
- `task.py validate` emits non-blocking hygiene warnings (yellow, exit code unchanged):
  code-file extension outside `.trellis/spec/`, `docs/`, `docs-site/`, or the task's
  own dir; and entries larger than `max_file_bytes`.

### 4. Validation & Error Matrix

- unreadable referenced file → skipped (pre-existing behavior, unchanged)
- file > `max_file_bytes` → truncated + truncation notice
- artifact > `max_artifact_bytes` → truncated + truncation notice
- next block would exceed `max_total_bytes` → index line instead of content
- referenced file contains NUL or invalid UTF-8 → binary-reference notice only
- invalid config value → default for that key + stderr warning, never a crash

### 5. Good/Base/Bad Cases

- Good: curated spec files of a few KB — output byte-identical to pre-cap behavior.
- Base: one 2 MiB file → ≤32 KiB inlined + notice; total payload ≤128 KiB.
- Binary: PNG or invalid UTF-8 with unlimited caps → path/size/reason notice,
  with no `=== path ===` block and no decoded bytes.
- Bad (guarded): setting values via env vars or CLI flags — not supported; config.yaml only.

### 6. Tests Required

- Python: `packages/cli/test/scripts/context-injection-limits.integration.test.ts`
  (probe-spawned; fixture matrix: at-cap / 1-over / UTF-8 straddle 2-byte & 3-byte /
  3-file total overflow / `0` disable / config override / golden under-cap / validate warnings).
- TS: `packages/cli/test/templates/pi.test.ts` `describe("pi extension: context injection limits (issue #441)")`
  — same matrix, asserts the exact frozen notice strings.
- OpenCode: `packages/cli/test/templates/opencode.test.ts`
  `describe("opencode context injection limits (issue #441)")` — same binary
  and limit behavior through the real prompt-injection plugin seam.
- Template: `trellis.test.ts` asserts config.yaml's `context_injection` section exists and is fully commented.

### 7. Wrong vs Correct

#### Wrong

Change a notice string, binary predicate, or cap semantics in one implementation
only; infer binary content from the extension; or account only file bodies (not
headers/notices) toward the total budget.

#### Correct

Treat the notice strings, byte-based binary predicate, key names, ordering, and
accounting rules above as a frozen cross-implementation contract; change all
three loaders plus their regression suites in the same commit.

> **Warning**: Pi's jsonl block format converged to the Python format
> (`=== path ===` headers) in this change — an approved deviation from Pi's old
> `## file` + `---` format. Directory-type jsonl entries remain Python-only; the
> Pi extension skips them (pre-existing platform difference).

## Parent / Child Task Tree Contract

### Scope / Trigger

Use parent/child task trees when a request contains multiple deliverables that can be planned, implemented, checked, and archived independently. The hierarchy is for work structure and review scope, not for dependency scheduling.

### Signatures

```bash
python3 ./.trellis/scripts/task.py create "<title>" --description "<one-line summary>" --slug <name> --parent <parent-dir>
python3 ./.trellis/scripts/task.py add-subtask <parent-dir> <child-dir>
python3 ./.trellis/scripts/task.py remove-subtask <parent-dir> <child-dir>
```

### Contracts

| Contract              | Enforcer                                      | Behavior                                                                                                                          |
| --------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| New child creation    | `task_store.py`                               | `create --parent` writes the child's `parent` field and appends the child directory name to the parent's `children` list.         |
| Existing task link    | `task_store.py`                               | `add-subtask` links two existing active tasks; the child must not already have a different parent.                                |
| Unlink                | `task_store.py`                               | `remove-subtask` removes the child from the parent's `children` and clears the child's `parent`.                                  |
| Parent responsibility | workflow / skills                             | Parent task owns source requirements, task map, cross-child acceptance, and final integration review.                             |
| Child responsibility  | workflow / skills                             | Child task owns one independently verifiable deliverable, including its own dependencies and acceptance criteria.                 |
| Archive progress      | `script-conventions.md` / `children_progress` | Parent `children` is historical. Archiving a child does not prune it from the parent; missing active children count as completed. |

### Good / Base / Bad Cases

- **Good**: parent task records the overall requirement set and lists child deliverables; each child has its own PRD and any ordering dependency is written in that child's planning artifacts.
- **Base**: a single lightweight task uses no parent/child structure.
- **Bad**: parent task is started as a generic "manager" implementation task while child tasks are the only real deliverables.
- **Bad**: one child depends on another but the dependency is only implied by the parent/child tree. The child artifact must state the dependency explicitly.

### Tests Required

- Workflow template guidance must mention when to use parent/child task trees and where dependency ordering belongs.
- Task system references must match the archive invariant in `script-conventions.md`.

---

## Workflow Step Detail Loading

`.trellis/workflow.md` contains per-phase step detail under `#### X.X` headings, with per-platform variants demarcated by `[Platform Name, ...]` … `[/Platform Name, ...]` blocks.

Load step detail on demand (both commands and hooks use this):

```bash
python3 ./.trellis/scripts/get_context.py --mode phase                                   # Phase Index (no --step)
python3 ./.trellis/scripts/get_context.py --mode phase --step 1.1                        # Step 1.1 (all platforms)
python3 ./.trellis/scripts/get_context.py --mode phase --step 1.2 --platform cursor      # Step 1.2, cursor-filtered
```

Platform markers are filtered by matching `[...]` block membership against the given platform name (case-insensitive; accepts `claude-code` and `Claude Code`). Lines outside any marker block are always kept.

---

## Windows Encoding Fix

All hook scripts that output to stdout must include the Windows encoding fix.
This includes platform-specific `session-start.py` copies that opt out of
`shared-hooks/session-start.py` (`codex/hooks/session-start.py` and
`copilot/hooks/session-start.py`), because they still print JSON payloads with
`ensure_ascii=False`.

When a hook can resolve the Trellis project directory before printing, prefer
the shared helper from `.trellis/scripts/common/__init__.py`:

```python
def configure_project_encoding(project_dir: Path) -> None:
    scripts_dir = project_dir / ".trellis" / "scripts"
    if str(scripts_dir) not in sys.path:
        sys.path.insert(0, str(scripts_dir))

    try:
        from common import configure_encoding  # type: ignore[import-not-found]

        configure_encoding()
    except Exception:
        pass
```

Call it after resolving `project_dir` and before `json.dumps(...,
ensure_ascii=False)` is printed.

For standalone hooks that cannot safely import `.trellis/scripts/common`, use
the local fallback pattern:

```python
# IMPORTANT: Force stdout to use UTF-8 on Windows
# This fixes UnicodeEncodeError when outputting non-ASCII characters
if sys.platform == "win32":
    import io as _io
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[union-attr]
    elif hasattr(sys.stdout, "detach"):
        sys.stdout = _io.TextIOWrapper(sys.stdout.detach(), encoding="utf-8", errors="replace")  # type: ignore[union-attr]
```

### Tests Required

- Regression coverage must assert every platform-specific Python
  `session-start.py` template contains:
  - `from common import configure_encoding`
  - `configure_encoding()` before printing JSON
  - `ensure_ascii=False` at the JSON output boundary
- When a platform copies rather than consumes `shared-hooks/session-start.py`,
  treat Windows stdout encoding as part of the copied contract, not as an
  optional implementation detail.

---
