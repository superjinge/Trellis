# Workflow-State Breadcrumb Contract

Runtime contract for the per-turn `<workflow-state>` breadcrumb injected on UserPromptSubmit by `inject-workflow-state.py` / `inject-workflow-state.js`. Body text lives solely in `.trellis/workflow.md`.

## Overview

The breadcrumb is the only per-turn channel while a task is active. Hosts may expose it in sub-agent turns, and hooks lack a stable main-vs-sub-agent identity signal. Therefore:
- Every `[required · once]` step in a phase must appear in that phase's breadcrumb block (else main sessions skip required gates).
- Wording must self-exempt `trellis-implement` / `trellis-check` readers so sub-agents never spawn nested Trellis sub-agents.

## Marker Syntax & `\1` Invariant

```text
[workflow-state:STATUS]
<body>
[/workflow-state:STATUS]
```

- `STATUS` charset: `[A-Za-z0-9_-]+`.
- Parser regex (`packages/cli/src/templates/shared-hooks/inject-workflow-state.py` `_TAG_RE`, `packages/cli/src/templates/opencode/plugins/inject-workflow-state.js`):
  `[workflow-state:([A-Za-z0-9_-]+)]\s*\n(.*?)\n\s*[/workflow-state:\1]`
- **Parser ↔ stripper invariant:** strippers (`session-start.py` copies, `workflow_phase.py`) MUST also use `\1`. A non-backreference regex swallows surrounding text on typo'd close tags while the parser drops the block (silent loss). Pinned in `test/regression.test.ts` (`_strip_breadcrumb_tag_blocks only strips matched STATUS pairs`).

## Runtime Contract

1. Walk up from stdin JSON `cwd` to `.trellis/` (absent → exit 0).
2. `common.active_task.resolve_active_task()`: no pointer → `no_task`; deleted dir → `stale_<source_type>`.
3. Read `task.json.status`; missing/malformed/statusless `task.json` → `task_error` (keeping task dir name in header).
4. Parse `[workflow-state:STATUS]` blocks from `.trellis/workflow.md`. Codex maps `planning`/`in_progress` → `planning-inline`/`in_progress-inline` per `codex.dispatch_mode`.
5. Emit body in `<workflow-state>...</workflow-state>`, or `Refer to workflow.md for current step.` if absent.
6. Output `{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"..."}}`. `_detect_platform()` sets `hookEventName` to `BeforeAgent` for `gemini`, `UserPromptSubmit` for all others (`claude`, `cursor`, `codex`, `qoder`, `codebuddy`, `droid`, `copilot`, `kiro`). Never hardcode `UserPromptSubmit` for new platforms.

## OpenCode `experimental.chat.messages.transform` Contract

Context is injected in-memory via `experimental.chat.messages.transform` — never `chat.message` (which persists into SQLite/TUI/Web history and leaks into revert).

- Helpers: `findLatestUserMessageIndex`, `latestUserPromptText`, `platformInputFromMessages` (`{ sessionID, agent } | null`), `prependEphemeralText`. Hook input is `{}`; identity comes from latest user `info`.
- Clone **only** the latest `info.role === "user"` message; earlier messages and ordinary part objects remain untouched references; never mutate original `parts`.
- Prepend `{ type: "text", text, synthetic: true }` (no `prt_...` ID needed, so attachment-only turns still receive context).
- Skip keyword checks only ordinary user text (`findUserTextPart`). On skip keyword, workflow-state no-ops while SessionStart still injects.
- SessionStart rebuilds compact context every model call; `<first-reply-notice>` appears only when no assistant message exists.
- Error leaves `output.messages` unchanged (prepend runs last). Skip both plugins when `info.agent` is `trellis-implement`/`trellis-check`/`trellis-research`, or on `TRELLIS_HOOKS=0` / `TRELLIS_DISABLE_HOOKS=1` / `OPENCODE_NON_INTERACTIVE=1`. Both plugin orders must keep ephemeral parts before ordinary parts.
- Tests: clone/attachment helpers, reversed plugin orders deep-comparing history, first-reply-notice, skip keywords, disable/sub-agent exclusions, init/update/dogfood byte parity.

## Source of Truth & Update Boundary

- `.trellis/workflow.md` is the **only** editable source for breadcrumbs. Never re-add fallback dicts to `.py`/`.js` hooks.
- Phase/step headings and platform markers outside `[workflow-state:*]` are also parsed by `workflow_phase.py` / `get_context.py`, so `trellis update` MUST update hash-tracked `workflow.md` whole-file (never partial tag-block merges).

## Status Writer Table

Every writer of `task.json.status` (hooks never write it; `linear_sync.py` writes `meta.linear_issue` only):

| Writer | Location | Value |
|---|---|---|
| `cmd_create` | `packages/cli/src/templates/trellis/scripts/common/task_store.py` | `"planning"` (sets pointer unless `--no-start` or conflict) |
| `_record_start_state` | `packages/cli/src/templates/trellis/scripts/task.py` | `"in_progress"` (if prior `"planning"`; also sets `branch`) |
| `cmd_archive` | `packages/cli/src/templates/trellis/scripts/common/task_store.py` | `"completed"` (after `_validate_branch_metadata`, then `mv` to `archive/YYYY-MM/`) |
| `emptyTaskJson` | `packages/cli/src/utils/task-json.ts` | `"planning"` |
| `getBootstrapTaskJson` / `getJoinerTaskJson` | `packages/cli/src/commands/init.ts` | `"in_progress"` |
| migration-task (`emptyTaskJson`) | `packages/cli/src/commands/update.ts` | `"planning"` |

## Explicit Task Switching

`task.py create` and `task.py start <dir> [--switch] [--allow-empty-context]` call read-only `common.task_utils.active_task_conflict(task_dir, repo_root) -> str | None` before replacing the session pointer:

| Current session state | `create` | `start <different-task>` |
|---|---|---|
| Non-terminal (`!= completed/done`) or unreadable `task.json` | Succeeds; keeps pointer, prints `--switch` hint | Exit 1; pointer, metadata, `after_start` hooks untouched |
| No pointer, stale pointer, or terminal task | Activates new task | Starts normally |
| No session identity | Creates without pointer | Degraded mode: updates target/branch and runs hooks without pointer |

- `--switch` replaces pointer (old task status unchanged) after target/path/context checks pass. Canonical equivalent paths restart without `--switch`. `create --no-start` skips activation; `create --force` handles creation collisions only.
- Per-session isolation (no single-session fallback); no concurrency lock within one session. Never call `set_active_task()` before conflict checks pass. Tests: `test/scripts/task-switch.integration.test.ts`.

## Lifecycle Events, Reachability & Custom Statuses

- **`after_create`** → `"planning"` (`--force` refuses overwriting tasks with active children); **`after_start`** → `"in_progress"` (if prior `"planning"`; `cmd_start` rejects archived/non-active tasks via `is_within_tasks_dir` and terminal statuses via `can_start_task_status` before pointer/hook writes); **`after_finish`** → status **unchanged** (clears session pointer only — use `after_archive` for external "done" sync); **`after_archive`** → `"completed"` then archived (rolls back `task.json` and child `parent` links on move/unlink failure).
- Canonical cross-language lifecycle/status/progress contract lives in `contracts/golden/task-lifecycle-v1.json` (paired with `task-hierarchy-v1.json` and `workflow-selection-v1.json` `capabilityCases`, mirrored byte-for-byte into `trellis-hud`). `is_terminal_task_status` / `isTerminalTaskStatus` normalize trim + lowercase for `completed` and `done`.
- Reachable breadcrumbs: `no_task`, `task_error`, `planning`/`planning-inline`, `in_progress`/`in_progress-inline`, `stale_<source_type>` (generic fallback). **`completed` is dead in normal flow** (`clear_task_from_sessions` clears pointer before `mv`).
- `test/regression.test.ts` pins: `no_task` asks creation consent; `planning` states artifact gate (PRD-only vs `prd.md`/`design.md`/`implement.md`); `in_progress` mentions commit (Phase 3.4).
- Custom statuses: add `[workflow-state:my-status]` to `.trellis/workflow.md` + a `task.json.hooks.after_*` writer + writer-table row.

## Hook Reachability Matrix

| Channel | Main | Hook-inject | Pull-prelude | Extension-backed |
|---|:---:|:---:|:---:|:---:|
| `<workflow-state>` | yes | host-dependent | host-dependent | host-dependent |
| `inject-subagent-context` | no | yes | no | no |
| `shared.ts:buildPullBasedPrelude` | n/a | n/a | yes | fallback |

- Hook-inject: claude, cursor, codebuddy, droid, kiro (`agentSpawn`), opencode, antigravity (`PreToolUse`/`invoke_subagent`). Pull-prelude: codex, gemini, qoder, copilot. Extension: pi. Hookless: kilo, devin.
- Shared artifact order: jsonl → `prd.md` → `design.md` (if present) → `implement.md` (if present).

## Rules & Cross-Refs

- **DO:** edit `.trellis/workflow.md` for wording; keep whole-file `trellis update`; mirror `[required · once]` gates into breadcrumbs; update this spec on syntax/hook/update/writer/lifecycle/reachability changes.
- **DON'T:** re-add fallback dicts; partial-merge `workflow.md`; add status writers unlisted above; use `after_finish` as done; assume sub-agents cannot see breadcrumbs.

See `cli/backend/quality-guidelines.md` ("Routing Fixes: Audit ALL Entry Paths") and `cli/backend/commands-workflow.md` (`[trellis-continuation]` stripping parity + `<trellis-subagent-guard>`).
