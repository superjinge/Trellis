# Platform Integration — SessionStart Budget & Adaptive Notice

## Adaptive First-Reply Notice

One-shot visible proof that SessionStart context loaded — injected inside `<first-reply-notice>` near the top of startup context (not a new payload field or host UI feature).

| Implementation | Surface | Adaptive notice? | Update-hint rider? |
| --- | --- | --- | --- |
| `shared-hooks/session-start.py` | `hookSpecificOutput.additionalContext` + `additional_context` (or Kiro plain stdout) | Yes | Yes |
| `codex/hooks/session-start.py` | Codex SessionStart payload (when hooks enabled & approved) | Yes | No |
| `opencode/lib/session-utils.js` + `plugins/session-start.js` | Prepended to first user message, persisted once per session | Yes | No |
| `pi/extensions/trellis/index.ts.txt` | Memoized in `before_agent_start.systemPrompt` per context key | Yes | No |
| `copilot/hooks/session-start.py` | `SessionStart.hookSpecificOutput.additionalContext` | No | No |

Contracts:
- Language priority (exact order): (1) language of the user's current request that triggered the first reply; (2) explicitly established project communication language (only if the request has no clear natural language); (3) exact neutral fallback ``Trellis SessionStart ✓``.
- Must NOT alter the language of the rest of the response; must NOT infer language from OS locale, source files, README, or git history; emit **once per session**.
- Never hard-code a fixed language (e.g., "say once in Chinese").
- When no update hint is returned, the rendered notice MUST be **byte-identical** to `FIRST_REPLY_NOTICE` (no empty block, no placeholder line).
- OpenCode persists startup context once per session; Pi memoizes identical `systemPrompt` bytes per context key; Copilot stays notice-free until end-to-end consumption is verified.

## SessionStart Update Reminder

Lives exclusively inside `<first-reply-notice>` in `shared-hooks/session-start.py` (never as a separate context block, which models read without relaying):

- Public API: `common.session_context.get_update_hint(repo_root: Path, context_key: str | None = None) -> str | None` returns `"Trellis update available: {current} -> {latest}, run trellis update"` or `None`.
- Private helpers: `_update_marker_path(repo_root, context_key)` in `common/session_context.py`; `_resolve_update_hint(trellis_dir, context_key)` and `_build_first_reply_notice(update_hint)` in `shared-hooks/session-start.py`.
- When present, insert exactly one line between `_FIRST_REPLY_NOTICE_HEAD` and `_FIRST_REPLY_NOTICE_TAIL`:
  `Also relay this Trellis maintenance notice on its own line in that same reply: {update_hint}`
- **Thread `context_key` in** (from hook stdin): without it, fallback hits `TERM_SESSION_ID` then `ppid-{n}` — `TERM_SESSION_ID` scopes a terminal *window*, muting future sessions in that window.
- Marker path: `.trellis/.runtime/update-check-{safe_key}.marker` (sanitized key truncated to 160 chars).
- Marker write timing: write **before** version comparison so up-to-date installs probe once per session. If the CLI probe fails, hangs, or is absent, do **not** write the marker so the next session retries.
- Missing scripts dir, import error, or probe exception → fail open returning `None` (bare `Exception` catch is intentional).

| Condition | Result |
| --- | --- |
| Marker exists for context key | `None` (no probe) |
| No readable project version | `None` |
| Probe fails / hangs / CLI absent | `None`, marker NOT written |
| `current >= latest` | Marker written, `None` |
| `current < latest` | Marker written, hint returned |
| Hint is `None` | Notice byte-identical to `FIRST_REPLY_NOTICE` |

## Single-Git Probe Overlap

To trim cold-start latency, `shared-hooks/session-start.py` runs `_format_git_state(code_root)` in a daemon thread executing a **single** `git status --porcelain=v1 -b` call (extracting both branch name and dirty path count) and overlaps it with `_resolve_update_hint(...)`, config/workflow loading, and spec-index collection, then joins the thread (`timeout=4`) immediately before building `<current-state>`.

Keep `FIRST_REPLY_NOTICE` byte-identity and update-hint marker rules completely intact — the background git thread never touches the notice block, marker file, or payload schema.

## Per-Platform Output Schema

`shared-hooks/session-start.py` MUST emit **both** shapes so every host reads context:

```python
{
    # Claude / Gemini / Qoder / CodeBuddy / Droid / Copilot — nested camelCase
    "hookSpecificOutput": {
        "hookEventName": "SessionStart",
        "additionalContext": context_text,
    },
    # Cursor — top-level snake_case
    "additional_context": context_text,
}
```

Never refactor to single-format output (dropping `additional_context` breaks Cursor for all models). `inject-subagent-context.py` follows the same dual-emission pattern (Cursor `permission` + `updated_input` alongside Claude `hookSpecificOutput`). **Exception**: ZCode `PreToolUse` emits nested `hookSpecificOutput.updatedInput` only due to strict stdout schema diagnostics.

## Size Constraint & Orientation-Only Budget

Claude Code truncates `hookSpecificOutput.additionalContext` at **~20 KB** (showing only a ~2 KB preview and dumping the rest to `tool-results/hook-*-additionalContext.txt`, which agents rarely read). Codex is similarly tight on large repos.

Target budget (measured on Trellis dev repo — **6.0 KB total**, well under 20 KB):

| Block | Size | Contents |
| --- | ---: | --- |
| `<session-context>` | 0.1 KB | Fixed orientation header |
| `<current-state>` | 0.3 KB | Developer, git summary, active task, journal, spec index count |
| `<trellis-workflow>` | 4.4 KB | Compact Phase Index (stripped of workflow-state blocks, comments, platform markers) |
| `<guidelines>` | 0.5 KB | Artifact read order + spec index paths only (incl. `.trellis/spec/guides/index.md`) |
| `<ready>` | 0.1 KB | Fixed footer |

**Design rules**:
- Inject orientation and paths, never full `workflow.md`, inlined `.trellis/spec/*/index.md`, or command-sized instructions.
- Report task status and artifact presence without bypassing the planning review gate (lightweight PRD-only vs complex `prd.md` + `design.md` + `implement.md`).
- For `in_progress` tasks, point to per-turn `<workflow-state>` and restate artifact-first context order (`prd.md` -> `design.md if present` -> `implement.md if present` -> jsonl entries).
- Keep regression tests for adaptive notice priority, fallback, byte-identity with `FIRST_REPLY_NOTICE`, failing/hanging CLI retry, `context_key`-scoped marker naming, OpenCode first-message persistence, Pi memoized `systemPrompt`, and notice-free Copilot.
