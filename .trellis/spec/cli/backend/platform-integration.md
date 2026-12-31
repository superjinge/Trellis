# Platform Integration Guide

How to add support for an AI CLI platform. Currently 21 platforms are registered — `PLATFORM_IDS` in `packages/cli/src/configurators/index.ts` is the authoritative list.

## Architecture

Centralized registry pattern:
- **Data registry:** `packages/cli/src/types/ai-tools.ts` (`AI_TOOLS` metadata record).
- **Function registry:** `packages/cli/src/configurators/index.ts` (`PLATFORM_FUNCTIONS`, one line per platform; top doc-comment is the add-a-platform checklist).
- **Shared configurator helpers:** `packages/cli/src/configurators/shared.ts` (`resolvePlaceholders`, `resolvePlaceholdersNeutral`, `resolveCommands`, `resolveSkills`, `resolveAllAsSkills`, `resolveBundledSkills`, `collectSkillTemplates`, `collectBothTemplates`, `collectSharedHooks`, `renderTemplateMap`, `writeTemplateMap`). See `configurator-shared.md`.
- **Template reader factory:** `packages/cli/src/templates/template-utils.ts` (`createTemplateReader()`).
- **Shared hooks:** `packages/cli/src/templates/shared-hooks/` (`session-start`, `inject-workflow-state`, `inject-subagent-context`, `inject-shell-session-context`), assigned via `SHARED_HOOKS_BY_PLATFORM`. Claude `statusLine` is not installed by default.
- **Common templates:** `packages/cli/src/templates/common/` — commands (`start`, `finish-work`), workflow skills (`before-dev`, `brainstorm`, `check`, `break-loop`, `update-spec`), and multi-file bundled skills (`trellis-channel`, `trellis-decompose`, `trellis-elevate`, `trellis-meta`, `trellis-session-insight`, `trellis-spec-bootstrap`, rendered neutrally so shared `.agents/skills/` stays byte-identical).
- **Version compare:** `packages/cli/src/utils/compare-versions.ts` (`compareVersions()` with prerelease support).
- **Derived helpers** (no scattered hardcoded lists): `ALL_MANAGED_DIRS`, `getConfiguredPlatforms()`, `isManagedPath()`, `isManagedRootDir()`, `getInitToolChoices()`, `configurePlatform()`, `getPlatformsWithPythonHooks()` — all exported from `configurators/index.ts`.

## Split Topic Specs

Focused files kept under the 32KB sub-agent injection cap:

- [Checklist Steps 1–4 (Registry & Structure)](./platform-integration/checklist-registry.md)
- [Checklist Step 4 (Neutral `.agents/skills` & Bundled Skills)](./platform-integration/checklist-shared-skills.md)
- [Checklist Steps 5–6 (Active Task Resolution)](./platform-integration/checklist-runtime.md)
- [Codex SubagentStart & Checklist Steps 7–11](./platform-integration/checklist-codex-and-tests.md)
- [Shared Hooks, Extension-Backed Platforms, Pi & Antigravity](./platform-integration/hooks-and-extensions.md)
- [Subagent Context Injection Classes (Class 1 / 2 / 3)](./platform-integration/subagent-context-classes.md)
- [Subagent Dispatch Protocol & Cross-Platform Invariants](./platform-integration/subagent-dispatch-contract.md)
- [Planning Artifacts, Context Limits, Task Trees & Windows Encoding](./platform-integration/artifacts-and-limits.md)
- [SessionStart `additionalContext` Size Constraint](./platform-integration/session-start-budget.md)
- [Workflow State Per-Turn Breadcrumb](./platform-integration/workflow-state-breadcrumb.md)
- [Bootstrap, Common Mistakes & Reference PRs](./platform-integration/bootstrap-and-pitfalls.md)

## What Is Automatically Derived

Do **not** edit manual lists for these — they derive from `configurators/index.ts`:
- `update.ts` backup dirs, template dirs (`template-hash.ts`), `getConfiguredPlatforms()`, `cleanupEmptyDirs()` whitelist, `collectPlatformTemplates()` dispatch loop
- `init.ts` `TOOLS[]`, configurator dispatch, Windows Python detection

## Command Format by Platform

Authoritative prefix is `AI_TOOLS[id].templateContext.cmdRefPrefix` (check the registry on any mismatch):

| Platform | Command Format | File Format |
|---|---|---|
| Claude Code, OpenCode, CodeBuddy, Droid | `/trellis:xxx` | `.md` |
| Gemini CLI | `/trellis:xxx` | `.toml` |
| Copilot | `/trellis:xxx` | `.prompt.md` |
| ZCode | `/trellis:xxx` | `.md` + `SKILL.md` + `config.json` |
| Cursor | `/trellis-xxx` | `.md` |
| Qoder | `/trellis-<name>` + `$<skill>` | `.md` (frontmatter) + `SKILL.md` |
| Devin, Grok Build | `/trellis-xxx` | `.md` + `SKILL.md` |
| Pi Agent | `/trellis-xxx` + `/skill:<name>` | `.md` + `SKILL.md` + TS extension |
| Trae IDE | `/trellis-xxx` | `.md` (frontmatter) + `SKILL.md` + `hooks.json` |
| Oh My Pi | `/trellis-xxx` | `.md` (YAML frontmatter) + TS extension |
| Snow CLI | `/trellis-xxx` | `.json` prompt commands + `SKILL.md` |
| Kilo, Antigravity | `/<workflow-name>` | `.md` |
| Codex, Kiro | `$<skill-name>` / `/skills` | `SKILL.md` |
| Kimi Code | `/skill:trellis-<name>` | `SKILL.md` |
| Reasonix | `/skill trellis-<name>` | `SKILL.md` |

## Command Set by Platform Capability

`resolveCommands(ctx)` / `resolveAllAsSkills(ctx)` / `resolveAllAsSkillsNeutral(ctx)` filter `start` **only when `ctx.agentCapable && ctx.hasHooks`** (both flags required; `continue` and `finish-work` are always emitted):

| Group | Count | Platforms | `start` emitted? |
|---|---:|---|---|
| `agentCapable && hasHooks` | 13 | `claude-code`, `cursor`, `kiro`, `gemini`, `qoder`, `codebuddy`, `copilot`, `droid`, `pi`, `zcode`, `trae`, `omp`, `snow` | No (SessionStart hook injects context); **exception:** Pi re-adds `.pi/prompts/trellis-start.md` (`session_start` is notify-only) |
| `agentCapable && !hasHooks` | 5 | `opencode`, `codex`, `reasonix`, `grok`, `kimi` | Yes (no SessionStart hook protocol Trellis owns) |
| `!agentCapable` | 3 | `kilo`, `antigravity`, `devin` | Yes (manual equivalent) |

Recount whenever changing `AI_TOOLS[id].templateContext` flags.

**Key platform notes:**
- **ZCode** ships workspace `.zcode/config.json` (SessionStart + UserPromptSubmit via shared hooks) and is **class-1** for sub-agent context (PreToolUse matcher `Agent|Task` mutates prompts via `hookSpecificOutput.updatedInput`).
- **`hasHooks=false` gotcha:** it means "no project-level SessionStart hook protocol," not "no automation." OpenCode still injects via `plugins/session-start.js`; Codex has UserPromptSubmit only; Kimi hooks live in user-level `~/.kimi-code/config.toml` (unwritable by Trellis). Query the exact capability you need.
