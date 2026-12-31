# Campaign 4 Design: Workflow, Spec & Hook Burden Reduction

## Architecture Overview (`codebase-design` Vocabulary)

Campaign 4 organizes four cohesive workstreams around existing owning **Modules** and **Seams**, preserving 100% of external **Interfaces** (CLI flags, hook JSON envelopes, `context_injection` config keys, and workflow `W01–W08` contracts) while maximizing **Depth**, **Leverage**, and **Locality**.

---

## Workstream A — Hook & Git Hot-Path Deepening

### 1. `common/git.py:main_worktree_root()` (`O(1)` Main-Checkout Fast Path)

- **Owning Module**: `packages/cli/src/templates/trellis/scripts/common/git.py` (mirrored byte-for-byte to `.trellis/scripts/common/git.py`).
- **Change**: Short-circuit before `_probe_main_worktree_root(repo_root)`:
  ```python
  if (
      not os.environ.get("GIT_DIR")
      and not os.environ.get("GIT_WORK_TREE")
      and (repo_root / ".git").is_dir()
  ):
      return None
  ```
- **Invariant**: In Git, a main working tree stores `.git/` as a directory; a linked worktree always uses a `.git` regular file (`gitdir: ...`); a bare repository has no `.git/` subdirectory (so bare-repo safety documented on `main_worktree_root` stays intact). When `GIT_DIR` or `GIT_WORK_TREE` is set, fall through to `_probe_main_worktree_root`.
- **Locality**: One fix eliminates 2 `git` subprocess spawns (~52ms) across every caller (`get_developer`, `get_developer_workflow`, `inject-workflow-state.py`, `session-start.py`, `task.py`).

### 2. Pre-Import Fast Exits in the 3 `PreToolUse` Entrypoints

**Sketch-2 Comparison**:

| Dimension | Design A: Inline Raw-Stdin Lexical Pre-Filter *(Selected)* | Design B: Shared Pre-Filter Helper in `_hook_runtime.py` |
| --- | --- | --- |
| **Interface & Depth** | Entrypoints keep their existing stdin/stdout **Interface**; non-target calls exit using only `os`, `sys`, and POSIX `select` | Forces callers to import `_hook_runtime.py` (912 LOC) + `pathlib` + `re` + `json` before exiting |
| **Startup Latency** | Skips `_hook_runtime`, `pathlib`, `re`, and `json` completely on non-target tool calls | Loses the import-avoidance win on every `write_file`/`edit_file`/`run_command`/`invoke_subagent` |
| **AST Zero-Dup Invariant** | Zero duplicated top-level helper `def`s across hook files (Campaign 3 test stays green) | Same, but worse runtime latency |

- **Exact Match Tokens & Host Safety**:
  - `guard-workflow-write.py`: if `".trellis"` is absent from both raw stdin and `os.getcwd()`, fast-exit noop (Antigravity `{"decision": "ask"}` if script path is under `.agents`/`.agent`/`.gemini/config` or raw stdin contains `"workspacePaths"`, `"toolCall"`, `"artifactDirectoryPath"`, or `"PreInvocation"`; empty stdout otherwise).
  - `inject-shell-session-context.py`: if raw stdin lacks `task.py`, `get_context.py`, `add_session.py` AND (not Antigravity OR lacks `git`, `python`, `pypy`, `task_store`, `active_task` guard tokens), fast-exit noop. Preserve Cursor `beforeShellExecution` `{"permission": "allow"}` whenever the top-level `"command"` key is present in a non-tool-call payload.
  - `inject-subagent-context.py`: verify exact `AGENTS_ALL` members during implementation so no alias (e.g., `"implement"`, `"check"`, `"research"`, `"finish"`, `"trellis-"`, `"swarm"`, `"SubagentStart"`) is missed; fast-exit noop before importing `_hook_runtime` or heavy helpers when none match.
- **Kiro Non-Closing Stdin Safety**: Pre-import raw reads MUST use POSIX `select.select` with the 0.2s timeout (never blocking `sys.stdin.read()`); on `os.name == "nt"` or non-selectable streams, fall through to `_rt.load_hook_input()`.
- **Deletion Test**: Removing these inline pre-filters forces every non-target tool call to import the full hook runtime; keeping them inline avoids introducing a shallow wrapper **Module**.

### 3. `inject-workflow-state.py` Marker-First Antigravity Repeat Fast Path

- Reorder `main()` so when `platform == "antigravity"`, immediately after lightweight `bootstrap_trellis_roots` and `should_defer_global_hook`, read `agy-preinvocation-<conv>.json` and check `(userTurnStep, lastUserInputHash, stateFingerprint)` **before** importing `common.paths`, `common.antigravity`, or parsing `.trellis/config.yaml` via `_read_trellis_config()`.
- **Invariants**:
  - Any new user turn (including one containing `no-trellis`) changes `userTurnStep` or `lastUserInputHash`, misses the marker, and falls through to `_read_trellis_config()` + `prompt_has_skip_keyword()`.
  - Any mid-turn edit to `.runtime/sessions/`, `task.json`, `workflow.md`, or `.developer` changes `stateFingerprint`, misses the marker, and re-renders immediately.
  - Child sessions never write a main-session marker, so skipping `is_antigravity_child_session` import on a marker hit cannot leak breadcrumbs into child sessions (verify explicitly in tests).
- **Target**: `inv=0` median `<= 55ms` (from ~105ms); `inv=3` repeat median `<= 42ms` (from ~58ms).

### 4. `session-start.py` Single-Git Status & Concurrent Update Probe

- `_format_git_state(repo_root)` collapses 2 `git` calls into 1 `git status --porcelain=v1 -b` call: parses header line `## No commits yet on <branch>`, `## HEAD (no branch)` -> `(detached)`, or `## <branch>...<upstream>` / `## <branch>`, and counts subsequent non-empty lines as dirty paths. Falls back cleanly on error.
- Run `_format_git_state(effective_code_root)` and `_resolve_update_hint(trellis_dir, context_key)` concurrently via `ThreadPoolExecutor(max_workers=2)` only when the update marker file does not already exist; skip thread-pool creation completely when the marker exists (`_resolve_update_hint` returns `None` in `< 0.1ms`).
- Preserves 100% of `session-start-budget.md` contracts (`FIRST_REPLY_NOTICE` byte-identity when no update hint exists, update-hint rider placement, marker-before-compare semantics).
- **Target**: latency cut `>= 35%`, total payload `<= 5.5 KB` (from 8.0 KB).

---

## Workstream B — Subagent Prompt Ordering, 3-Way Context Parity & Antigravity Agent Frontmatter

**Sketch-2 Comparison**:

| Dimension | Design A: Universal Task-First + Artifact-First Parity *(Selected)* | Design B: Antigravity-Only Degradation |
| --- | --- | --- |
| **Interface & Parity** | Preserves the single 3-way contract across Python, Pi, and OpenCode documented in `artifacts-and-limits.md` | Forks context semantics between Antigravity and other platforms |
| **Tail-Truncation & Budget Safety** | Oversized JSONL specs degrade to index lines before `prd.md`/`design.md`/`implement.md` ever degrade; host tail-truncation never drops `Active task:` or constraints | Leaves Pi and OpenCode exposed to spec-driven artifact starvation |

- **Exact Per-Engine Changes**:
  1. **Python (`packages/cli/src/templates/shared-hooks/inject-subagent-context.py`)**: in `_build_role_context_blocks()`, materialize `prd.md` -> `design.md` -> `implement.md` immediately after the worktree/isolated-workspace block and **before** `get_agent_context()` (JSONL entries). In `build_implement_prompt`, `build_check_prompt`, and `build_finish_prompt`, place `## Your Task ({original_prompt})`, `## Workflow`, and `## Important Constraints` (plus `audit_section` for check/finish) **above** `## Your Context ({context})`. Keep `<!-- trellis-hook-injected -->` on line 1.
  2. **Pi (`packages/cli/src/templates/pi/extensions/trellis/index.ts.txt`)**: in `buildContext()`, call `materializeTaskArtifacts(...)` **before** iterating `readJsonlEntries(dir, jsonlName)` so task artifacts get first claim on `ContextBudget`. In `buildPrompt()`, place `## Delegated Task` (`promptText`) ahead of `ctx` (keep `<!-- trellis-hook-injected -->` present for Pi agent detection). Mirror to `.pi/extensions/trellis/index.ts` if present/tracked.
  3. **OpenCode (`packages/cli/src/templates/opencode/plugins/inject-subagent-context.js`)**: in `getImplementContext` and `getCheckContext`, materialize `prd.md` -> `design.md` -> `implement.md` before `ctx.readJsonlWithFiles(jsonlPath, limits, budget)`; reorder `buildImplementPrompt` / `buildCheckPrompt` / `buildFinishPrompt` to put task/workflow/constraints ahead of `{context}`.
  4. **OMP (`packages/cli/src/templates/omp/extensions/trellis/index.ts.txt`)**: verify `prd.md` is materialized ahead of JSONL entries and prompt keeps task instructions ahead of bulky context.
- **Antigravity Agent Frontmatter (`packages/cli/src/templates/antigravity/agents/trellis-{implement,check,research}.md` & `.agents/agents/`)**:
  - Verified against `https://antigravity.google/docs/subagents.md`:
    - `trellis-implement.md` & `trellis-check.md`: add `mainAgent: false` and `tools: [read_file, edit_file, write_file, run_command]`.
    - `trellis-research.md`: add `mainAgent: false` and `tools: [read_file, edit_file, write_file, run_command, search_web]`.
    - Keep `subagent: true`, `model: inherit`, and omit `excludeDefaultComponents` (default `false` preserves auto-provisioned `send_message`).
    - Lock the exact allowlist in `spec-invariants.test.ts` to prevent hangs from unmapped/misspelled tool names.

---

## Workstream C — Spec Slimming (49 -> 0) & Executable Contract Migration

- **Ownership & Locality**: Mechanically verifiable repository invariants move out of prose into executable Vitest contracts (`packages/cli/test/contracts/spec-invariants.test.ts`); specs retain only architectural **Seams**, ownership rationale, and non-obvious cross-task traps (`<= 9,400 chars` per file).
- **Executable Contracts in `packages/cli/test/contracts/spec-invariants.test.ts`**:
  1. Dogfood script twin parity (`.trellis/scripts/` <-> `packages/cli/src/templates/trellis/scripts/`, excluding `__pycache__`/`.pyc`).
  2. Dogfood shared-hooks parity (`.agents/hooks/`, `.claude/hooks/`, `.cursor/hooks/`, `.codex/hooks/` excl. Codex `session-start.py` <-> `packages/cli/src/templates/shared-hooks/`).
  3. Native `workflow.md` twin parity (`.trellis/workflow.md` <-> `packages/cli/src/templates/trellis/workflow.md`).
  4. Antigravity custom agent frontmatter contract (verified `tools:` allowlist only, `subagent: true`, `mainAgent: false`, mirrored between template and `.agents/agents/`).
  5. `CLAUDE_PROJECT_DIR` strictly last in `detect_platform` `env_map` inside `_hook_runtime.py`.
  6. Structured-file dispatch table parity and `spec-check --drift` health invariant (`0 hard, 0 drift, 0 soft`).
- **49-Spec Slimming Strategy**:
  - **Tier 1 (`9.4K–16K`, 23 files)**: Tighten in place by removing duplicated code blocks, exhaustive file/flag tables, ticket archaeology, and prose checklists now covered by executable tests.
  - **Tier 2 (`16K–26K`, 26 files)**: Prune redundant prose first; split genuinely multi-topic specs along clean topic **Seams** into `<topic>/<subtopic>.md` and link every new sub-spec from its owning `index.md` so `spec-check --drift` stays at 0 orphans, 0 broken links, 0 dead code refs, and 0 soft warnings.

---

## Workstream D — Fast-Track vs Full-Track Workflow Tiers & Phase Index Slimming

- **Single Source of Truth**: `.trellis/workflow.md` mirrored byte-for-byte to `packages/cli/src/templates/trellis/workflow.md` (no extra `.trellis/workflows/fast-track.md` variant).
- **Decision Matrix in `### Request Triage`**:
  - **Fast-Track**: single-module fix / localized change (`<= 2` files, no state-machine/schema/wire-protocol/public-interface change, clear requirements). May skip heavy task ceremony (session opt-out or lightweight PRD-only with `task.py start --allow-empty-context`), **must still run** blast-radius check (`impact`), targeted/property tests, and `code-review-expert` Interactive review. Escalates immediately to Full-Track if scope crosses module seams or fails verification.
  - **Full-Track**: multi-module (`>= 3` files), public-interface / schema / state-machine / cross-repo changes, or ambiguous scope. Full Phase 1 (`prd.md` + `design.md` + `implement.md` + curated JSONL + user review before `task.py start`) -> Phase 2 (`trellis-implement` / `trellis-check` with `Pass: final` + `Deep audit: required`) -> Phase 3 (`trellis-update-spec` + commit + `/trellis:finish-work`).
- **Phase Index Slimming**: Compress prose inside `## Phase Index` (~5,840 chars -> ~3,000–3,500 chars) while preserving all `[workflow-state:*]` required enforcement lines, `[trellis-continuation]`, `[Platform]` markers, and `W01–W08` contract invariants.

---

## Dependency Categories, Testing Strategy & Rollback

- **Dependencies**: All touched **Modules** are local-substitutable (temp dirs, temp git repos/worktrees, synthetic hook JSON stdin, Vitest, Hypothesis).
- **Live-Session Safety**: Always run `py_compile` and targeted tests before copying modified hook scripts into `.agents/hooks/`.
- **Rollback**: Work lives strictly in `Trellis` on `feat/personal-agy-pi-cursor` as cleanly grouped commits per workstream; zero CLI flag or wire-protocol breaking changes.
