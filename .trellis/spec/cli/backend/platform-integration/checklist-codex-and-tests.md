# Platform Integration — Codex SubagentStart & Checklist Steps 7–11

### Scenario: Codex Native `SubagentStart` Context Delivery

#### 1. Scope / Trigger

Trigger: Codex has a native sub-agent start hook. Trellis must send only the
dispatched role's task context to a child without letting a stale environment
override the parent session or letting a missing parent borrow another window's
task.

#### 2. Signatures

```python
def resolve_active_task(
    repo_root: Path,
    platform_input: dict[str, Any] | None = None,
    platform: str | None = None,
    *,
    allow_single_session_fallback: bool = True,
    allow_environment_context: bool = True,
) -> ActiveTask: ...
```

The native hook path calls this resolver with `platform="codex"`,
`allow_single_session_fallback=False`, and
`allow_environment_context=False`. Other callers retain both defaults.

#### 3. Contracts

- Generated `.codex/hooks.json` keeps `UserPromptSubmit` and adds a
  `SubagentStart` matcher for exactly `trellis-implement`, `trellis-check`,
  and `trellis-research`.
- Codex hook input uses parent `session_id`, `agent_type`, and `cwd`. A valid
  result is JSON with
  `hookSpecificOutput.hookEventName="SubagentStart"` and
  `hookSpecificOutput.additionalContext` beginning with
  `<!-- trellis-hook-injected -->`.
- Implement/check context order is role JSONL, `prd.md`, optional `design.md`,
  then optional `implement.md`. Research receives the resolved `Active task:`
  path and research-only context; it must not read implement/check manifests.
- Codex may truncate model-visible `SubagentStart.additionalContext`, retain a
  head/tail preview, and add `Full hook output saved to: <path>`. Custom role
  profiles must treat this notice as stronger evidence than the marker: read
  the saved full output first, use the role-specific `Active task:` pull
  fallback if that read fails, and accept the marker as complete only when no
  saved-output notice is present. Marker absence without a saved-output notice
  also uses the pull fallback.
- Native dispatch (`codex.dispatch_mode: auto`) does not set a model on the
  spawned sub-agent by default — Codex's own precedence (spawn value ->
  `[agents]` default -> parent) means the child **inherits the main
  session's model** unless the generated `.codex/agents/trellis-*.toml`
  pins one. Users tune this by editing `model` / `model_reasoning_effort`
  directly on those three files (matches Codex's own docs); there is no
  `.trellis/config.yaml` indirection. `configureCodex()` and
  `collectTemplateFiles()` (via `preserveCodexAgentModelKeys()` in
  `configurators/codex.ts`) both extract any existing top-level `model` /
  `model_reasoning_effort` lines from the on-disk file and re-insert them
  after `sandbox_mode` in the freshly rendered template before writing or
  hashing, so `trellis init` / `trellis update` never clobber a user-pinned
  model and never flag the pinned lines as a modified-file conflict. Static
  templates ship these as commented hint lines only.

#### 4. Validation & Error Matrix

| Condition | Required result |
| --- | --- |
| recognised role + parent session maps to a live task | emit role-specific `additionalContext` |
| unknown/missing/malformed parent session | exit successfully with no output |
| one unrelated runtime session exists | no output; never use sole-session fallback |
| inherited `TRELLIS_CONTEXT_ID` conflicts with parent session | parent `session_id` wins on this native path |
| complete output contains marker and no saved-output notice | child uses the injected role context directly |
| output contains `Full hook output saved to: <path>` | child reads the referenced full output before role work |
| referenced full-output file cannot be read | child uses its role-specific `Active task:` pull fallback |
| no saved-output notice and marker is absent | child uses its role-specific `Active task:` pull fallback |
| stale/missing task, malformed hook JSON, or unexpected error | fail open; Codex still starts the child |
| non-Trellis `agent_type` | no Trellis output |

#### 5. Good / Base / Bad Cases

- Good: a parent session dispatches `trellis-implement`; the child receives
  its curated implementation context and does not dispatch another role.
- Good: Codex truncates a long payload but supplies a saved-output path; the
  child reads that file before using any marker retained in the head preview.
- Base: project Hook trust is pending; the child reads the dispatch prompt's
  `Active task:` value and follows the marker-absent pull protocol.
- Bad: a retained marker causes the child to ignore a saved-output notice, or
  research loads `implement.jsonl` / `check.jsonl`.

#### 6. Tests Required

- Parse generated Hook config and assert both event registrations plus the
  narrowed matcher.
- Black-box the shared hook for valid, unknown, malformed, concurrent, and
  non-Trellis subagents; assert the output envelope, marker, ordering, and
  environment-override isolation.
- Cover `auto` default, explicit `inline`, legacy `sub-agent`, and invalid
  configuration across JSONL seeding, effective workflow platform, and the
  Codex workflow-state banner.
- Assert `configureCodex()` and `collectPlatformTemplates("codex")` remain
  byte-equivalent and distribute the shared injector.
- Assert all three generated role profiles place the saved-output notice check
  before marker handling, fall back when the saved file is unreadable or the
  marker is absent, and preserve implement/check/research role boundaries.

#### 7. Wrong vs Correct

**Wrong:** call the ordinary resolver with defaults from `SubagentStart`; its
environment override and single-session compatibility fallback can select a
different parent task.

**Correct:** make the strict native call explicit while preserving the defaults
for legacy shell, hook, and pull-based consumers.

**Wrong:** treat `<!-- trellis-hook-injected -->` as proof that the entire
model-visible payload survived host truncation.

**Correct:** let `Full hook output saved to: <path>` take precedence, read that
file first, and use the role-specific pull fallback only when recovery fails.

### Step 7: Documentation

| File           | Change                                         |
| -------------- | ---------------------------------------------- |
| `README.md`    | Add platform to supported tools list           |
| `README_CN.md` | Add platform to supported tools list (Chinese) |

### Step 8: Build Scripts

| File                        | Change                                                      |
| --------------------------- | ----------------------------------------------------------- |
| `scripts/copy-templates.js` | No change needed (copies entire `src/templates/` directory) |

### Step 9: Project Config (Optional)

If Trellis project itself should support the new platform:

| Directory                       | Contents                       |
| ------------------------------- | ------------------------------ |
| `.{platform}/`                  | Project's own config directory |
| `.{platform}/commands/trellis/` | Slash commands                 |
| `.{platform}/agents/`           | Agents                         |
| `.{platform}/hooks/`            | Hooks                          |
| `.{platform}/settings.json`     | Settings                       |

### Step 10: Gitignore

| File         | Change                                                    |
| ------------ | --------------------------------------------------------- |
| `.gitignore` | Add local config patterns (e.g., `{platform}.local.json`) |

### Step 11: Tests (MANDATORY)

> **Warning**: Dynamic iteration tests (e.g., `PLATFORM_IDS.forEach`) only verify registry metadata. They do NOT cover platform-specific runtime behavior. You MUST add explicit tests.

| Test File                                | What to Add                                                                                                                                                                                                             |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/templates/{platform}.test.ts`      | **NEW FILE**: Verify the platform's template-module readers (`getAllAgents()`, `getAllHooks()`, `getHooksConfig()`, `getSettings()` — whichever it exposes) return the expected set, content non-empty, format valid. Assert one bundled skill file by name if the platform ships them |
| `test/configurators/platforms.test.ts`   | Detection test: `getConfiguredPlatforms` recognizes tracked Trellis templates but ignores native platform directories. Content test: `configurePlatform` writes the expected paths, no compiled artifacts. **The `configure` ⟷ `collectTemplates` parity assertions are registry-wide and cover a new platform automatically — do not copy them per platform** |
| `test/commands/init.integration.test.ts` | Init test: `init({ {platform}: true })` creates correct directory. Negative assertions: add `.{configDir}` checks to existing platform tests                                                                            |
| `test/templates/extract.test.ts`         | `get{Platform}TemplatePath()` returns existing dir. `get{Platform}SourcePath()` deprecated alias equals template path                                                                                                   |
| `test/regression.test.ts`                | Platform registration: `AI_TOOLS.{platform}` exists with correct `configDir`. cli_adapter: `commonCliAdapter` contains `"{platform}"` and `".{configDir}"`. Update `withTracking` list if `collectTemplates` is defined |

For extension-backed platforms like Pi Agent, add explicit regression coverage that no Python hook files are installed under the platform config directory and that the generated extension exposes the required sub-agent and hook-equivalent event surface.

---
