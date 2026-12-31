# Platform Integration — SessionStart `additionalContext` Size Constraint

## SessionStart Hook: additionalContext Size Constraint

### Adaptive First-Reply Notice

#### 1. Scope / Trigger

Trellis uses a one-shot visible acknowledgment as proof that otherwise-hidden
SessionStart context loaded. This contract applies to every live implementation
that already provides that proof: the shared Python hook used by Claude Code,
Cursor, Gemini, Qoder, CodeBuddy, Droid, Kiro, Trae, and ZCode; the Codex hook;
OpenCode's startup plugin; and Pi's SessionStart-equivalent
`before_agent_start` context.

The acknowledgment is an instruction inside the existing context string, not a
new payload field or host UI feature. Copilot remains notice-free until its
model-visible consumption is verified end to end.

#### 2. Signatures

| Implementation | Injection signature | Adaptive notice? |
| --- | --- | ---: |
| `shared-hooks/session-start.py` | Existing shared hook output (`hookSpecificOutput.additionalContext` plus host-specific aliases, or Kiro's plain stdout context) | Yes |
| `codex/hooks/session-start.py` | Existing Codex SessionStart payload when hooks are enabled and approved | Yes |
| `opencode/lib/session-utils.js` + `plugins/session-start.js` | Compact context prepended to the first user message and marked for persistence | Yes |
| `pi/extensions/trellis/index.ts.txt` | Memoized SessionStart-equivalent context added to `before_agent_start.systemPrompt` | Yes |
| `copilot/hooks/session-start.py` | Microsoft's documented `SessionStart.hookSpecificOutput.additionalContext` payload | No |

The **update-hint rider** (see below) is narrower still — it exists only in
`shared-hooks/session-start.py`. Codex's own `session-start.py`, the OpenCode
plugin, and the Pi extension each build their own payload and do not carry it.

#### 3. Contracts

- Put `<first-reply-notice>` near the top of model-visible startup context,
  before current-state or other orientation blocks.
- On the first visible assistant reply, briefly acknowledge that Trellis
  SessionStart context loaded, then continue directly with the user's request.
- Choose the acknowledgment language in this exact order:
  1. the language of the user's current request, meaning the user message that
     triggered the first visible reply;
  2. if that request has no clear natural language, an explicitly established
     project communication language;
  3. if neither provides a language, the language-neutral fallback exactly
     `Trellis SessionStart ✓`.
- The acknowledgment must not alter the language used for the remainder of the
  response.
- Emit the acknowledgment only once per session. Do not repeat it on later
  assistant replies.
- Do not infer a fallback language from operating-system locale, source files,
  README frequency, commit history, or other repository content.
- Keep hook payload keys, compact context content, event timing, and
  per-session deduplication unchanged.
- OpenCode persists startup context once per session. Pi memoizes identical
  startup `systemPrompt` bytes per context key.
- **The Trellis update reminder rides this block, and only this block.** When
  `get_update_hint()` returns a hint, exactly one line is inserted between the
  notice head and tail: `Also relay this Trellis maintenance notice on its own
  line in that same reply: {update_hint}`. When it returns `None` the notice is
  **byte-identical** to the plain `FIRST_REPLY_NOTICE` constant — no empty
  block, no placeholder line, nothing to diff. See "SessionStart update
  reminder" below.

#### 4. Validation & Error Matrix

| Condition | Required behavior |
| --- | --- |
| First request has a clear natural language | Acknowledgment uses that request language; the rest of the response keeps its intended language |
| Request has no clear natural language and project instructions explicitly establish a communication language | Acknowledgment uses the explicit project language |
| Neither request nor project instructions provide a language | Acknowledgment is exactly `Trellis SessionStart ✓` |
| Later assistant reply in the same session | No repeated acknowledgment |
| Repeated OpenCode message in one session | Startup context is not prepended again |
| Repeated Pi turn with the same context key | Memoized startup `systemPrompt` bytes remain stable |
| Shared or Codex hook output | Existing payload keys and `SessionStart` event name remain unchanged |
| Copilot SessionStart | Context remains notice-free |

#### 5. Good / Base / Bad Cases

- **Good:** an English request receives a brief English proof-of-load sentence,
  then the requested work continues in English.
- **Base:** a code-only request in a project that explicitly establishes Japanese
  as its communication language receives a brief Japanese acknowledgment.
- **Fallback:** a request and project with no language signal receive
  `Trellis SessionStart ✓`, then processing continues directly.
- **Bad:** the notice says `say once in Chinese`, requires `exactly one short
  Chinese sentence`, includes a fixed Chinese acknowledgment, or causes the
  remainder of an otherwise non-Chinese response to switch languages.

#### 6. Tests Required

- Execute shared and Codex hook templates; assert exact payload shape, normal
  compact context blocks, the adaptive priority, neutral fallback, one-shot
  rule, and absence of fixed Chinese wording.
- Build OpenCode context and exercise its plugin entry point; assert adaptive
  notice content, first-message prefix and persistence, and no second injection
  in the same session.
- Exercise Pi `before_agent_start`; assert normal startup/workflow context,
  adaptive notice content, and byte-stable memoized `systemPrompt` behavior.
- Keep Copilot regression assertions notice-free.
- Validate the injected instruction contract deterministically. Do not attempt
  to test an LLM's actual language classification in template tests.

#### 7. Wrong vs Correct

```text
# Wrong: fixed language steers the conversation
<first-reply-notice>Say once in Chinese that Trellis loaded.</first-reply-notice>

# Correct: request language -> explicit project language -> neutral fallback
<first-reply-notice>
Use the language of the user message that triggered this reply. If it has no
clear natural language, use an explicitly established project communication
language. Otherwise output exactly `Trellis SessionStart ✓`. Continue directly
without altering the language of the remainder of the response. Emit once.
</first-reply-notice>
```

### SessionStart update reminder

#### 1. Scope / Trigger

Cross-layer contract change: a Python module's private helper became public and
gained a second caller in a different layer (the shared hook), and that caller
changes user-visible output. The reminder previously existed only on the
`get_context.py` text-mode path, so hook-driven platforms — Claude Code
included — never saw it. This repo ran ten versions behind before anyone
noticed.

#### 2. Signatures

```python
# .trellis/scripts/common/session_context.py:460
def get_update_hint(repo_root: Path, context_key: str | None = None) -> str | None

# .trellis/scripts/common/session_context.py:421 (private)
def _update_marker_path(repo_root: Path, context_key: str | None = None) -> Path

# shared-hooks/session-start.py:322 (private)
def _resolve_update_hint(trellis_dir: Path, context_key: str | None) -> str | None

# shared-hooks/session-start.py:85 (private)
def _build_first_reply_notice(update_hint: str | None) -> str
```

#### 3. Contracts

- `get_update_hint` returns `"Trellis update available: {current} -> {latest}, run trellis update"` or `None`. It is public because two layers call it; do not re-privatize.
- `context_key` is **passed in, not re-resolved**. The hook already read the session id from hook stdin; that is more reliable than `session_context`'s environment-only fallback chain. Shell entry points pass nothing and keep the old behavior.
- The once-per-session marker is `.trellis/.runtime/update-check-{safe_key}.marker`, where `safe_key` is the sanitized context key truncated to 160 chars. With no context key it falls back to `TERM_SESSION_ID`, then `ppid-{n}`. **That fallback is why the key must be threaded through**: `TERM_SESSION_ID` identifies a terminal *window*, so the marker would mute the reminder for every later session opened in the same window.
- The marker is written before the version comparison, not after, so a probe that finds no update still costs one `trellis --version` per session rather than one per turn.
- The whole path is best-effort. A missing scripts dir, an import error, or any exception while probing versions leaves the payload untouched (`session-start.py:341` catches bare `Exception` on purpose).
- Scope is the shared hook only. Codex's own `session-start.py`, the OpenCode plugin, and the Pi extension build their own payloads and do not carry the rider.

#### 4. Validation & Error Matrix

| Condition | Behavior |
| --- | --- |
| Marker already exists for this context key | `None` — no version probe at all |
| No project version readable | `None` |
| Version probe fails, hangs, or the CLI is absent | `None`, marker **not** written, so the next session retries |
| Current version ≥ latest | Marker written, `None` returned |
| Current version < latest | Marker written, hint returned |
| Hint is `None` | Notice is byte-identical to `FIRST_REPLY_NOTICE` |
| Scripts dir missing / import fails | `None`; SessionStart context still emitted normally |

#### 5. Good / Base / Bad Cases

- **Good:** a session on an outdated install gets one extra line inside `<first-reply-notice>`, the model relays it on its own line in the first reply, and no later turn repeats it.
- **Base:** an up-to-date install produces the unchanged notice, byte for byte. This is the property to assert — it is what proves the feature is invisible when it has nothing to say.
- **Bad:** the reminder is added as a separate context block. It then lives where `<first-reply-notice>` does not — model context nobody reads — which is the exact failure this change fixed.

#### 6. Tests Required

- `regression.test.ts` `[session-update-hint]`: assert the hint line appears between head and tail when a newer version is available. Assertion point is the rendered payload string, not `get_update_hint`'s return value.
- Assert byte-identity of the notice against `FIRST_REPLY_NOTICE` when no hint exists.
- Assert a failing or hanging `trellis` CLI leaves the payload untouched **and** leaves the check for the next session (covered by "[session-update-hint] a failing or hanging trellis CLI stays silent and leaves the check for the next session").
- Assert the marker filename derives from the passed context key, not from `TERM_SESSION_ID`, when both are present.

#### 7. Wrong vs Correct

##### Wrong

```python
# A second, always-present block
blocks.append(f"<trellis-update>{get_update_hint(repo_root)}</trellis-update>")
```

Two problems: it emits an empty block when there is no hint (so every payload differs from the previous release's bytes), and it lands in a channel the model reads but never speaks.

##### Correct

```python
notice = _build_first_reply_notice(_resolve_update_hint(trellis_dir, context_key))
```

One line inside the block that is already contracted to become spoken output; identical bytes to the plain constant when there is nothing to say.

### Per-Platform Output Schema

`shared-hooks/session-start.py` is consumed by hosts with **different sessionStart output schemas**. It must emit both shapes so every host reads the context it expects:

```python
{
    # Claude / Gemini / Qoder / CodeBuddy / Droid / Copilot — nested camelCase
    "hookSpecificOutput": {
        "hookEventName": "SessionStart",
        "additionalContext": context_text,
    },
    # Cursor — top-level snake_case per cursor.com/docs/agent/hooks
    "additional_context": context_text,
}
```

Each host ignores keys it does not recognize, so dual emission is safe. **Do not refactor to single-format output** — dropping the Cursor key breaks Cursor's auto-context injection for all models (not just GPT). The same multi-format convention exists in `inject-subagent-context.py` (Cursor's `permission` + `updated_input` alongside Claude's `hookSpecificOutput`). ZCode is the exception: its PreToolUse hook should emit the live-tested nested `hookSpecificOutput.updatedInput` shape only, because ZCode's hook diagnostics describe strict stdout schemas.

### Constraint

Claude Code truncates `hookSpecificOutput.additionalContext` at **~20 KB**. When exceeded, only a ~2 KB preview is shown and the full payload is written to a fallback file (`tool-results/hook-*-additionalContext.txt`). AI agents do **not** proactively read the fallback file, so any content past the preview is effectively invisible.

Codex has even tighter limits — users report 40-80 KB payloads consuming most of the context window on large projects.

### Size Budget (measured on Trellis dev repo)

| Block                |       Size | Notes                                                                                                                                 |
| -------------------- | ---------: | ------------------------------------------------------------------------------------------------------------------------------------- |
| `<session-context>`  |     0.1 KB | Fixed                                                                                                                                 |
| `<current-state>`    |     0.3 KB | Compact developer/git/task state                                                                                                      |
| `<trellis-workflow>` |     4.4 KB | Compact Phase Index after stripping workflow-state blocks, comments, and platform markers; detailed phase bodies are loaded on demand |
| `<guidelines>`       |     0.5 KB | Context order + spec index paths only                                                                                                 |
| `<ready>`            |     0.1 KB | Fixed                                                                                                                                 |
| **Total**            | **6.0 KB** | **Under 20 KB ✓**                                                                                                                     |

Historical note: pre-workflow-rewrite (v0.4.0-beta.10) the payload included a 16 KB `<instructions>` block (start.md content). Later iterations injected a large `<workflow>` block. Current SessionStart uses `<trellis-workflow>` with a compact Phase Index and leaves detailed steps to `/trellis:continue` / phase-context loading.

### Guidelines: Paths-only

Before: every `.trellis/spec/*/index.md` was inlined in `<guidelines>` (10 KB+
on this repo). Main agents rarely need every index at SessionStart, and
sub-agents receive their specific spec / research context through
`implement.jsonl` / `check.jsonl` or pull-based prelude loading.

Now: `<guidelines>` contains only the artifact read order and available spec
index paths, including `.trellis/spec/guides/index.md`. Agents read the relevant
index on demand after the task and phase are known.

### Task Status Guidance

`SessionStart` reports task status and artifact presence, but it does not
approve implementation. Planning tasks stay behind the review gate: lightweight
tasks may be PRD-only, while complex tasks need `prd.md`, `design.md`, and
`implement.md` before `task.py start`.

For `in_progress` tasks, `SessionStart` points the AI to the per-turn
`<workflow-state>` block and restates the implementation/check context order.
Dispatch-vs-inline behavior belongs to workflow-state, skills, and agent
definitions, not to a large SessionStart instruction block.

### Design Decision: Inject Orientation, Not References

**Context**: earlier SessionStart payloads injected full `workflow.md`, full
`get_context.py` output, and sometimes command-sized instruction blocks. Large
repositories crossed host truncation thresholds, leaving the AI with a preview
instead of the actual workflow guidance.

**Decision**: SessionStart now injects only compact orientation:

1. compact current state (developer, git summary, active task, journal, spec
   index count)
2. compact `<trellis-workflow>` Phase Index
3. artifact read order and spec index paths
4. current `<task-status>`

Detailed workflow steps, task artifacts, and spec content are loaded on demand
through `/trellis:continue`, `get_context.py --mode phase --step <X.Y>`, skills,
sub-agent context injection, or pull-based preludes.

**Rule**: When adding content to SessionStart, prefer paths and one-action
orientation over inline reference text. Keep the measured total comfortably
below host truncation limits.

---
