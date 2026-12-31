# Platform Integration — Checklist (Steps 1–4 Registry & Structure)

## Checklist: Adding a New Platform

When adding a new platform `{platform}`, update the following:

### Step 1: Type Definitions (data registry)

| File                    | Change                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `src/types/ai-tools.ts` | Add to `AITool` union type                                                                              |
| `src/types/ai-tools.ts` | Add to `CliFlag` union type                                                                             |
| `src/types/ai-tools.ts` | Add to `TemplateDir` union type                                                                         |
| `src/types/ai-tools.ts` | Add entry to `AI_TOOLS` record (name, configDir, cliFlag, defaultChecked, hasPythonHooks, templateDirs) |

**This single entry automatically propagates to**: `BACKUP_DIRS`, `TEMPLATE_DIRS`, `getConfiguredPlatforms()`, `cleanupEmptyDirs()`, `initializeHashes()`, init `TOOLS[]` prompt, Windows detection.

### Step 2: CLI Flag

| File                   | Change                                                |
| ---------------------- | ----------------------------------------------------- |
| `src/cli/index.ts`     | Add `--{platform}` option                             |
| `src/commands/init.ts` | Add `{platform}?: boolean` to `InitOptions` interface |

> Note: Commander.js options and TypeScript interfaces require static declarations — cannot be derived from registry. A compile-time assertion `_AssertCliFlagsInOptions` in `init.ts` will catch missing `InitOptions` fields — you'll get a build error if `CliFlag` has a value not present in `InitOptions`.

### Step 3: Configurator (function registry)

| File                              | Change                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------- |
| `src/configurators/{platform}.ts` | Create new configurator exporting **`collect{Platform}Templates(): Map<string, string>`**       |
| `src/configurators/index.ts`      | Add **`{platform}: fromTemplates(collect{Platform}Templates)`** to `PLATFORM_FUNCTIONS`         |

Do **not** write a `configure{Platform}` — `fromTemplates` derives it, so the
platform's file set is described exactly once and `trellis init` and `trellis
update` cannot disagree about it. Copy `configurators/cursor.ts` (30 lines) or
`configurators/antigravity.ts` (15 lines) as the shape.

Only three platforms spell both fields, each for a named residual: claude-code
(the `--with-statusline` flag), codex (an intentionally empty `.codex/skills/`),
zcode (a stderr notice). A residual is work that survives *after* the shared
writer and cannot be a path→content pair; it never adds a file. If your
platform seems to need one, read `configurator-shared.md` → "Template maps"
first — the parity oracle in `test/configurators/platforms.test.ts` will fail
the build if it is really just an extra write.

### Step 4: Templates

> **Key concept**: Most platforms now derive their content from `src/templates/common/` (commands + skills) via `resolvePlaceholders()` in `configurators/shared.ts`. Platform-specific template directories only contain **agents**, **settings/hooks config**, and platform-specific overrides. The `createTemplateReader()` factory from `src/templates/template-utils.ts` eliminates boilerplate in platform `index.ts` files.

**Standard with shared hooks** (Qoder, CodeBuddy, Droid, Cursor, Gemini, Trae):

| Directory                                                | Contents                                                                |
| -------------------------------------------------------- | ----------------------------------------------------------------------- |
| `src/templates/{platform}/`                              | Root directory                                                          |
| `src/templates/{platform}/index.ts`                      | Uses `createTemplateReader(import.meta.url)` — exports agents, settings |
| `src/templates/{platform}/agents/`                       | Agent definitions (`.md` files — implement, check, research)            |
| `src/templates/{platform}/settings.json` or `hooks.json` | Platform settings / hook config (may use `{{PYTHON_CMD}}` placeholder)  |

> Note: These platforms add the platform-independent hook scripts to their template map with `collectSharedHooks(".{platform}/hooks", "{platform}")` from `shared.ts`. Commands and skills come from `src/templates/common/` via `resolveCommands()` / `resolveSkills()` / `resolveAllAsSkills()`, usually through `collectBothTemplates()`. The `createTemplateReader()` factory provides `listMdAgents()`, `getSettings()`, etc. without per-platform boilerplate.
>
> Trae follows this shared-hook template pattern but writes `.trae/hooks.json`, `.trae/commands/trellis-*.md` with command frontmatter, `.trae/skills/`, `.trae/agents/`, and `.trae/hooks/`. Its main session uses `SessionStart` / `UserPromptSubmit` hooks; sub-agent context remains class-2 pull-based because Trae does not expose a Trellis-supported sub-agent prompt mutation surface.

**Claude Code pattern** (full hooks + agents + settings):

| Directory                            | Contents                                                     |
| ------------------------------------ | ------------------------------------------------------------ |
| `src/templates/claude/`              | Root directory                                               |
| `src/templates/claude/index.ts`      | Export functions for agents, hooks, settings                 |
| `src/templates/claude/agents/`       | Agent definitions (`.md` files — implement, check, research) |
| `src/templates/claude/hooks/`        | Claude-specific hook scripts (`.py` files)                   |
| `src/templates/claude/settings.json` | Claude settings (uses `{{PYTHON_CMD}}` placeholder)          |

> Note: Claude Code is the reference platform. It has its own hooks directory (not shared-hooks) because Claude hooks have platform-specific integration points. Commands come from `src/templates/common/commands/`.

**JS plugin pattern** (OpenCode):

| Directory                                    | Contents                     |
| -------------------------------------------- | ---------------------------- |
| `src/templates/{platform}/`                  | Root directory               |
| `src/templates/{platform}/commands/trellis/` | Slash commands (`.md` files) |
| `src/templates/{platform}/plugin/`           | JS plugin files              |
| `src/templates/{platform}/lib/`              | JS library files             |
| `src/templates/{platform}/package.json`      | Plugin dependencies          |

> Note: OpenCode uses JS plugins instead of Python hooks and has no `index.ts` template module — `collectOpenCodeTemplates()` (`opencode.ts:79-95`) walks the template directory instead, then adds commands and skills from `common/`. It is registered through `fromTemplates` like every other platform, so `trellis update` tracks OpenCode files normally. If a new platform uses JS plugins, follow this pattern — and note the walk's `EXCLUDE_PATTERNS` keeps `.js` (real plugin code) while dropping `.js.map` / `.d.ts` build artifacts.

**TypeScript extension pattern** (Pi Agent):

| Directory                                                  | Contents                                                                                  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/templates/{platform}/`                                | Root directory                                                                            |
| `src/templates/{platform}/index.ts`                        | Uses `createTemplateReader(import.meta.url)` — exports agents, settings, extension source |
| `src/templates/{platform}/agents/`                         | Agent definitions (`.md` files — implement, check, research)                              |
| `src/templates/{platform}/extensions/trellis/index.ts.txt` | Project-local extension source written to `.pi/extensions/trellis/index.ts`               |
| `src/templates/{platform}/settings.json`                   | Platform settings that enable extension, skills, and prompts                              |

> Note: Pi Agent uses project-local TypeScript extensions instead of Trellis Python hooks. Keep generated hooks under `.pi/extensions/`, write prompt templates under `.pi/prompts/trellis-*.md`, and do not copy `shared-hooks/*.py` into `.pi/`. Agent Skills write to the shared `.agents/skills/` root (same path Codex and Gemini CLI use) via `resolveSkillsNeutral()`, not a private `.pi/skills/` root — Pi discovers `.agents/skills/` natively, and keeping a separate `.pi/skills/` copy caused Pi to see every skill twice when Codex or Gemini was also installed (#447). `configDir` stays `.pi`; `supportsAgentSkills: true` adds `.agents/skills` to Pi's managed paths, same as Codex/Gemini. A rename-dir migration (`0.6.8.json`) relocates any pre-#447 `.pi/skills/` install into `.agents/skills/` on `trellis update`. For the nested Pi launcher contract, see "Scenario: Pi Sub-Agent Launcher".
>
> Pi is an explicit `trellis-start` exception: `session_start` is notify-only and cannot mutate model-visible context, so the configurator must keep `.pi/prompts/trellis-start.md` as a manual bootstrap fallback while the extension injects startup/full Trellis context through `before_agent_start.systemPrompt` and persists compact workflow/session context through a hidden custom message returned from `before_agent_start`.
>
> Project-local package isolation rule: when Trellis enables Pi for a project, `.pi/settings.json` does not include `npm:pi-subagents` in `packages` — Trellis's own tool is named `trellis_subagent`, so no name collision with community `subagent` tool exists. Users may install community sub-agent packages (nicobailon/pi-subagents or tintinweb/pi-subagents) independently.

**Skills pattern** (Codex, Kiro):

| Directory                                | Contents                                                      |
| ---------------------------------------- | ------------------------------------------------------------- |
| `src/templates/{platform}/`              | Root directory                                                |
| `src/templates/{platform}/index.ts`      | Uses `createTemplateReader(import.meta.url)` — exports agents |
| `src/templates/{platform}/agents/`       | Agent definitions (platform-specific format)                  |
| `src/templates/{platform}/settings.json` | Platform settings (optional)                                  |

> Note: Kiro uses `resolveAllAsSkills()` from `shared.ts` to fold every template into a SKILL.md with YAML frontmatter; Codex does the same through `resolveAllAsSkillsNeutral()` because it writes into the shared `.agents/skills/` root. Either way the result goes through `collectSkillTemplates(skillRoot, skills, bundledSkills)` into the platform's template map.
>
> **Qoder is a hybrid** — it has native Custom Commands (`.qoder/commands/{name}.md`) with required YAML frontmatter (`name` + `description`, flat layout per Qoder CLI docs), so session-boundary commands (`finish-work`, `continue`) go there via `resolveCommands()` + `wrapWithCommandFrontmatter()`, while the auto-triggered skills from `common/skills/` stay as `.qoder/skills/` via `resolveSkills()`. Use the `COMMAND_DESCRIPTIONS` registry in `shared.ts` (separate from `SKILL_DESCRIPTIONS`) for the short palette blurbs — command descriptions are one-line imperatives aimed at the user; skill descriptions are long prose aimed at the AI matcher.
>
> **Codex has a two-layer directory model:**
>
> | Layer                     | Install Path      | Template Source                           | Purpose                                                                           |
> | ------------------------- | ----------------- | ----------------------------------------- | --------------------------------------------------------------------------------- |
> | Shared skills             | `.agents/skills/` | Generated from `common/` templates        | Cross-platform skills (agentskills.io standard)                                   |
> | Codex config/agents/hooks | `.codex/`         | `src/templates/codex/{agents,hooks.json}` | Config, custom agents, UserPromptSubmit hook config, and compatibility hook files |
>
> **Key rules:**
>
> - Shared skills in `.agents/skills/` must NOT contain platform-specific references (no `--platform codex`, no `codex exec`)
> - Agent TOML format: `name` + `description` + `developer_instructions` + optional `sandbox_mode` (NOT `[sandbox_read_only]` + `prompt`)
> - Codex hooks require `features.hooks = true` in user config (Codex 0.129+; older versions accept legacy `codex_hooks = true`); 0.129+ also gates per-hook activation behind a one-time `/hooks` TUI review
> - Platform detection uses `.codex/` only — `.agents/skills/` alone does NOT trigger codex detection
> - `configDir` is `".codex"`, with `supportsAgentSkills: true` to auto-include `.agents/skills` in managed paths
>
> **Kimi Code is a hybrid skills platform** — workflow/bundled skills go to the shared `.agents/skills/` root via `resolveSkillsNeutral()` (byte-identical to Codex/Gemini/Pi; Kimi discovers that root natively), while the session-boundary commands (`start` / `continue` / `finish-work`, invoked as `/skill:trellis-<name>`) and the Trellis agent prompts are written as Kimi-private skills under `.kimi-code/skills/<name>/SKILL.md`. The same agent prompts are also installed as project-level custom sub-agent definitions at `.kimi-code/agents/trellis-{implement,check,research}.md` (Claude Code-compatible frontmatter), so the main session can dispatch `trellis-<name>` sub-agents directly; the skill copies stay as a guidance/fallback path. Kimi has no project-level hooks/settings file (hooks are user-level `~/.kimi-code/config.toml` only), so no hooks, settings, or extension files are written, and the agent prompts keep the pull-based prelude on implement/check (class-2).
