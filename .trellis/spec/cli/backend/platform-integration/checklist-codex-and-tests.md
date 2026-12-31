# Platform Integration — Codex SubagentStart & Checklist Steps 7–11

## Codex Native `SubagentStart` Context Delivery

Codex provides a native `SubagentStart` hook. Prevent stale env vars or unrelated windows from hijacking the child's task context:

```python
resolve_active_task(
    repo_root,
    platform_input=hook_input,
    platform="codex",
    allow_single_session_fallback=False,
    allow_environment_context=False,
)
```

Other callers keep both defaults `True`; the native Codex path MUST explicitly pass `False` for both.

Contracts:
- `.codex/hooks.json` keeps `UserPromptSubmit` and adds a `SubagentStart` matcher for exactly `trellis-implement`, `trellis-check`, and `trellis-research`.
- Input carries parent `session_id`, `agent_type`, and `cwd`. Valid output is JSON with `hookSpecificOutput.hookEventName="SubagentStart"` and `hookSpecificOutput.additionalContext` starting with `<!-- trellis-hook-injected -->`.
- Implement/check context order is artifact-first: `prd.md`, optional `design.md`, optional `implement.md`, then role JSONL (`implement.jsonl` / `check.jsonl`). Research receives the resolved `Active task:` path and research-only context — never load implement/check manifests.
- **Truncation recovery precedence**: when Codex truncates `SubagentStart.additionalContext`, it appends `Full hook output saved to: <path>`. Custom role profiles MUST treat that notice as stronger than `<!-- trellis-hook-injected -->`: read the saved full output first; fall back to `Active task:` pull loading if that read fails or if the marker is absent without a saved-output notice. Accept the marker as complete only when no saved-output notice is present.
- **User-pinned model preservation**: `codex.dispatch_mode: auto` leaves child model unset so children inherit the main session model unless `.codex/agents/trellis-*.toml` pins `model` / `model_reasoning_effort` (no `config.yaml` indirection). Both `configureCodex()` and `collectTemplateFiles()` run `preserveCodexAgentModelKeys()` (`configurators/codex.ts`) to extract top-level `model` / `model_reasoning_effort` lines and re-insert them after `sandbox_mode` before writing/hashing, preventing clobber or conflict flags. Static templates ship commented hints only.

| Condition | Result |
| --- | --- |
| Recognized role + live parent task | Emit role-specific `additionalContext` |
| Unknown/missing/malformed parent session | Exit 0, empty output |
| One unrelated runtime session exists | Empty output (no sole-session fallback) |
| Conflicting inherited `TRELLIS_CONTEXT_ID` | Parent `session_id` wins |
| Marker present, no saved-output notice | Use injected context directly |
| `Full hook output saved to: <path>` present | Read saved file first; pull fallback if unreadable |
| Marker absent, no saved-output notice | Use role-specific `Active task:` pull fallback |
| Stale/missing task, bad JSON, unexpected error | Fail open (child still starts) |
| Non-Trellis `agent_type` | No Trellis output |

Tests: verify `.codex/hooks.json` events + narrowed matcher; black-box valid/unknown/malformed/concurrent/non-Trellis inputs (envelope, marker, artifact-first order, env isolation); test `auto` / `inline` / `sub-agent` / invalid dispatch modes; verify `configureCodex()` ≡ `collectPlatformTemplates("codex")`; verify all three role profiles prioritize saved-output recovery before marker acceptance.

## Steps 7–11: Docs, Build, Project Config, Gitignore & Tests

- **Step 7 — Docs**: add platform to `README.md` and `README_CN.md`.
- **Step 8 — Build**: `scripts/copy-templates.js` copies all of `src/templates/` (no change needed).
- **Step 9 — Project config (optional)**: add `.{platform}/` (`commands/trellis/`, `agents/`, `hooks/`, `settings.json`) if Trellis itself uses the platform.
- **Step 10 — Gitignore**: add local config patterns (e.g., `{platform}.local.json`) to `.gitignore`.
- **Step 11 — Explicit tests (MANDATORY)**: `PLATFORM_IDS.forEach` checks metadata only, not runtime behavior.

| Test file | Required assertions |
| --- | --- |
| `test/templates/{platform}.test.ts` | Template-module readers return non-empty, valid files; assert one bundled skill file by name if bundled skills ship |
| `test/configurators/platforms.test.ts` | Detection recognizes tracked templates (ignores native dirs); expected paths and no compiled artifacts (`configure` ⟷ `collectTemplates` parity is already registry-wide) |
| `test/commands/init.integration.test.ts` | `init({ {platform}: true })` creates expected dir; add negative `.{configDir}` assertions to other platform tests |
| `test/templates/extract.test.ts` | `get{Platform}TemplatePath()` exists; deprecated alias matches |
| `test/regression.test.ts` | `AI_TOOLS.{platform}` metadata + `commonCliAdapter` contains `"{platform}"` and `".{configDir}"` + update `withTracking` if applicable |

For extension-backed platforms (e.g., Pi), also assert no Python hooks exist under the platform config dir and the extension exposes the required sub-agent tool and event handlers.
