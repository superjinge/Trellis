# Platform Integration — Planning Artifacts, Limits & Task Trees

## Planning Artifact and JSONL Context Contract

Task planning is artifact-driven:
- `prd.md` — always created by `task.py create` (requirements, constraints, acceptance criteria).
- `design.md` — required for complex tasks (technical design, boundaries, data flow, tradeoffs).
- `implement.md` — required for complex tasks (execution order, checklist, validation, rollback).
- `implement.jsonl` / `check.jsonl` — spec/research manifests (seeded empty on sub-agent-capable platforms only; never replace `implement.md`). Curation instructions print to console, never into the files.

Lightweight tasks may be PRD-only; complex tasks require `prd.md`, `design.md`, and `implement.md` before `task.py start`. File existence of `implement.jsonl` alone does NOT prove readiness.

**Row schemas**:
- Curated row: `{ "file": "<repo-relative-path>", "reason": "<one-line rationale>" }` (optional `type: "directory"` supported in Python; Pi skips directory entries). Rows without `file` are skipped as non-entries.
- Legacy placeholder `{"_example": "..."}` is rejected by `task.py validate` (exit 1) in both active and archived tasks. Delete or replace it.

**Validation & archive rules**:
- Empty `implement.jsonl` → `cmd_validate` exits `0`; `cmd_list_context` prints `(no curated entries yet)`.
- Missing referenced file → `File not found: ...` (exit 1).
- Archived self-references (`task_context.py`): preserve JSONL bytes; remap only exact `.trellis/tasks/<same-task-name>/...` prefixes into `.trellis/tasks/archive/<year-month>/<same-task-name>/`, keeping canonical target inside that archive copy. Missing archive copies fail even if a recreated active task exists; `..` or symlink escapes fail as missing. Other paths resolve from repo root.
- Missing/empty JSONL → readers tolerate and still load task artifacts.

## Context Injection Limits & Prompt Ordering Contract (3-Way)

Applies identically to ALL THREE implementations — any change to caps, notice bytes, binary detection, config keys, budget order, or prompt order MUST update all three and their tests together:

1. `packages/cli/src/templates/shared-hooks/inject-subagent-context.py`
2. `packages/cli/src/templates/pi/extensions/trellis/index.ts.txt`
3. `packages/cli/src/templates/opencode/plugins/inject-subagent-context.js` (helpers in `packages/cli/src/templates/opencode/lib/trellis-context.js`)

### Config (`.trellis/config.yaml`, commented in template; defaults in code)

```yaml
context_injection:
  max_file_bytes: 32768        # per implement.jsonl / check.jsonl referenced file
  max_artifact_bytes: 65536    # per task artifact (prd.md / design.md / implement.md)
  max_total_bytes: 131072      # whole payload; overflow degrades to index lines
```

- `0` disables that cap; negative/non-int → default for that key + stderr warning (never crash). Config-file only (no env/CLI overrides).
- Signatures: Python `common.config.get_context_injection_limits()`, `truncate_utf8(data, cap)`, `_is_binary_content(data)`; Pi TS `readContextInjectionLimits(repoRoot)`, `truncateUtf8(buf, cap)`; OpenCode JS `readContextInjectionLimits(repoRoot)`, `truncateUtf8(buf, cap)`, `materializeFile(...)`.

### Artifact-First Budget Order

All blocks share ONE `max_total_bytes` budget (counting `=== path ===` headers and notices). Read order is **artifact-first**, so oversized spec files degrade to index lines before task artifacts ever degrade:

1. `prd.md` — reason: `Requirements document`
2. `design.md` (if present) — reason: `Technical design document`
3. `implement.md` (if present) — reason: `Execution plan document`
4. Curated JSONL entries (`implement.jsonl` / `check.jsonl`)

### Task-First Prompt Ordering

Place task instructions ahead of injected reference context so models anchor on the objective immediately:

- Keep `<!-- trellis-hook-injected -->` on **line 1** when an active task is bound (required by agent definitions to detect injection).
- Section order: `## Your Task` (Python/OpenCode) or `## Delegated Task` (Pi) → `## Workflow` → `## Important Constraints` → `## Your Context` (injected artifacts + specs). Pi places `## Trellis Agent Definition` (and optional deep-audit block for `trellis-check`) before the context body.

### Frozen Notice Strings & Binary Rules

Byte-identical across all three implementations:
- Truncation: `\n[Trellis: truncated at {cap} bytes — read {path} for the full content]`
- Degradation: `[Trellis: not inlined (total context limit reached) — {path} ({size} bytes): {reason}]`
- Binary ref: `[Trellis: not inlined (binary file) — {path} ({size} bytes): {reason}]`

Rules:
- UTF-8-safe truncation: back off over continuation bytes; drop an incomplete lead byte.
- Byte-based binary check (never extensions): any NUL byte or invalid UTF-8 marks a JSONL-referenced file binary. Binary bytes are NEVER decoded or inlined even when `max_file_bytes` and `max_total_bytes` are `0`; emit only the binary-reference notice (counted toward total budget).
- `task.py validate` emits non-blocking yellow warnings for code-file extensions outside `.trellis/spec/`, `docs/`, `docs-site/`, or the task dir, and for entries > `max_file_bytes`.
- Unreadable referenced files are skipped.
- Pi uses `=== path ===` headers (matching Python/OpenCode) and skips `type: "directory"` rows.

**Tests**: `packages/cli/test/scripts/context-injection-limits.integration.test.ts`, `packages/cli/test/templates/pi.test.ts` (`#441`), `packages/cli/test/templates/opencode.test.ts` (`#441`), and `trellis.test.ts` (commented `context_injection` block).

## Parent / Child Task Tree Contract

Hierarchy tracks deliverable structure and review scope, NOT dependency scheduling (state dependencies explicitly in child artifacts).

```bash
python3 ./.trellis/scripts/task.py create "<title>" --description "<summary>" --slug <name> --parent <parent-dir>
python3 ./.trellis/scripts/task.py add-subtask <parent-dir> <child-dir>
python3 ./.trellis/scripts/task.py remove-subtask <parent-dir> <child-dir>
```

- `create --parent`: sets child `parent` and appends child dir name to parent `children`.
- `add-subtask`: links two existing active tasks (child must not already have a different parent).
- `remove-subtask`: removes child from parent `children` and clears child `parent`.
- Parent owns source requirements, task map, cross-child acceptance, and integration review; child owns one independently verifiable deliverable.
- Archiving a child does NOT prune parent `children` (historical list; missing active children count as completed in `children_progress`).

## Workflow Step Detail Loading

Load `.trellis/workflow.md` per-phase detail on demand (`#### X.X` headings, filtered by `[Platform Name, ...] ... [/Platform Name, ...]` blocks, case-insensitive accepting `claude-code` / `Claude Code`; unmarked lines always kept):

```bash
python3 ./.trellis/scripts/get_context.py --mode phase
python3 ./.trellis/scripts/get_context.py --mode phase --step 1.1
python3 ./.trellis/scripts/get_context.py --mode phase --step 1.2 --platform cursor
```

## Windows Encoding Fix

Every Python hook printing stdout JSON with `ensure_ascii=False` — including platform-specific `codex/hooks/session-start.py` and `copilot/hooks/session-start.py` — MUST call `from common import configure_encoding; configure_encoding()` after resolving `project_dir` and before `json.dumps(..., ensure_ascii=False)`.

For standalone hooks that cannot safely import `.trellis/scripts/common`, guard `sys.platform == "win32"` with `sys.stdout.reconfigure(encoding="utf-8", errors="replace")` (or `io.TextIOWrapper(sys.stdout.detach(), encoding="utf-8", errors="replace")`). Regression tests assert `from common import configure_encoding`, `configure_encoding()`, and `ensure_ascii=False` in every platform-specific `session-start.py` template.
