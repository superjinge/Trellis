# Platform Integration — Checklist (Steps 1–4 Registry & Structure)

## Step 1: Type Definitions (`src/types/ai-tools.ts`)

Add the new platform to:
- `AITool`, `CliFlag`, and `TemplateDir` union types.
- `AI_TOOLS` record (`name`, `configDir`, `cliFlag`, `defaultChecked`, `hasPythonHooks`, `templateDirs`).

Propagates automatically to `BACKUP_DIRS`, `TEMPLATE_DIRS`, `getConfiguredPlatforms()`, `cleanupEmptyDirs()`, `initializeHashes()`, init `TOOLS[]` prompt, and Windows detection.

## Step 2: CLI Flag & Options

- `src/cli/index.ts`: add `--{platform}` Commander option.
- `src/commands/init.ts`: add `{platform}?: boolean` to `InitOptions` (compile-time `_AssertCliFlagsInOptions` fails the build if a `CliFlag` is missing).

## Step 3: Configurator (`src/configurators/`)

- Export `collect{Platform}Templates(): Map<string, string>` in `src/configurators/{platform}.ts`.
- Register `{platform}: fromTemplates(collect{Platform}Templates)` in `src/configurators/index.ts`.
- Do **not** write a separate `configure{Platform}` — `fromTemplates` derives it so `init` and `update` share one file map.
- Only three platforms define both fields, each for a named non-file residual: `claude-code` (`--with-statusline`), `codex` (empty `.codex/skills/`), `zcode` (stderr notice). Parity tests in `test/configurators/platforms.test.ts` fail if a residual writes an extra file.

## Step 4: Templates

Commands and skills come from `src/templates/common/` via `resolvePlaceholders()` (or `resolvePlaceholdersNeutral()` for `.agents/skills/`). Platform dirs hold only agents, settings/hook configs, and platform-specific runtime files. Prefer `createTemplateReader(import.meta.url)` from `src/templates/template-utils.ts`.

| Pattern | Platforms | Key structure & rules |
| --- | --- | --- |
| Standard + shared hooks | Qoder, CodeBuddy, Droid, Cursor, Gemini, Trae | `agents/*.md` + `settings.json`/`hooks.json` + `collectSharedHooks(".{platform}/hooks", "{platform}")`. Trae writes `.trae/hooks.json`, `.trae/commands/trellis-*.md`, `.trae/skills/`, `.trae/agents/`, `.trae/hooks/` (main-session hooks only; class-2 pull-based sub-agents). |
| Claude Code (reference) | Claude Code | Platform-specific `hooks/` + `agents/*.md` + `settings.json`; commands from `common/commands/`. |
| JS plugin | OpenCode | `commands/trellis/`, `plugin/`, `lib/`, `package.json`; no `index.ts` template module — `collectOpenCodeTemplates()` walks the dir. `EXCLUDE_PATTERNS` keeps real `.js` plugin code while dropping `.js.map` / `.d.ts`. |
| TS extension | Pi Agent | `agents/*.md`, `settings.json`, `extensions/trellis/index.ts.txt` → `.pi/extensions/trellis/index.ts`. Prompts go to `.pi/prompts/trellis-*.md` (keep `trellis-start.md` fallback since `session_start` is notify-only). Shared skills go to `.agents/skills/` via `resolveSkillsNeutral()` (`supportsAgentSkills: true`, not `.pi/skills/`). Never copy `shared-hooks/*.py` into `.pi/`. Do not add `npm:pi-subagents` to `.pi/settings.json` (`trellis_subagent` has no collision). |
| Skills + TOML agents | Codex | Two-layer: shared `.agents/skills/` (via `resolveAllAsSkillsNeutral()`, no `--platform codex` / `codex exec`) + private `.codex/{agents/*.toml,hooks.json}`. TOML uses `name`, `description`, `developer_instructions`, optional `sandbox_mode`. Hooks need `features.hooks = true` (0.129+; legacy `codex_hooks = true`) + one-time `/hooks` approval. Detection checks `.codex/` only (`supportsAgentSkills: true`). |
| Skills + JSON agents | Kiro | `agents/*.json` + `resolveAllAsSkills()` via `collectSkillTemplates(...)`. |
| Hybrid commands + skills | Qoder | Native `.qoder/commands/{name}.md` (`name` + `description` frontmatter via `wrapWithCommandFrontmatter()` + `COMMAND_DESCRIPTIONS`) for session commands; auto-triggered skills in `.qoder/skills/`. |
| Hybrid shared skills + agents | Kimi Code | Workflow/bundled skills in `.agents/skills/` (`resolveSkillsNeutral()`); private command/agent skills in `.kimi-code/skills/<name>/SKILL.md` AND custom agents in `.kimi-code/agents/trellis-{implement,check,research}.md` (class-2 prelude; no project-level hooks/settings). |
