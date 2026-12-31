# Platform Integration — Checklist (Neutral `.agents/skills` & Bundled Skills)

#### Rule: `.agents/skills/` writes use `resolvePlaceholdersNeutral()`

`.agents/skills/` is a **shared destination**: multiple configurators (Codex, Gemini CLI 0.40+ via the workspace alias, future agentskills.io consumers) all write into the same path. Per-platform `{{CMD_REF:name}}` resolution (`$name` for Codex, `/trellis:name` for Gemini, etc.) makes the same `<skill>/SKILL.md` differ byte-for-byte depending on which configurator ran last → "last-writer-wins" content collisions and `.template-hashes.json` churn.

**Rule**: Anything written under `.agents/skills/` MUST be rendered via `resolvePlaceholdersNeutral()` (in `configurators/shared.ts`), which substitutes `` `name` (Trellis command) `` for `{{CMD_REF:name}}` instead of a platform prefix. All other placeholders (`{{CLI_FLAG}}`, `{{EXECUTOR_AI}}`, `{{USER_ACTION_LABEL}}`, conditionals, `{{PYTHON_CMD}}`) still resolve from the platform context — those don't appear in the auto-triggered skill templates from `common/skills/`, so the rendered output stays identical across writers.

Per-platform skill directories (`.claude/skills/`, `.cursor/skills/`, `.qoder/skills/`, etc.) keep using `resolvePlaceholders()` — `{{CMD_REF}}` resolves to the platform-correct slash form there, because no other configurator writes those paths.

**Command-as-skill fallback files under `.agents/skills/`** (currently `trellis-start/SKILL.md`, `trellis-continue/SKILL.md`, and `trellis-finish-work/SKILL.md`, written via `resolveAllAsSkillsNeutral()` by Codex) may use per-platform `{{CLI_FLAG}}` / `{{PYTHON_CMD}}` because they are user-invoked fallback entrypoints. They still go through the neutral helper to keep `{{CMD_REF}}` neutralized for consistency with the surrounding shared skills. Platforms with their own private command and skill roots should not write `.agents/skills/`; for example, ZCode writes workflow/bundled skills under `.zcode/skills/` and keeps slash commands under `.zcode/commands/trellis/*.md`.

**Wrong**:

```typescript
// Codex configurator
files.set(".agents/skills/check/SKILL.md", resolvePlaceholders(tmpl, codexCtx));
// Gemini configurator (later)
files.set(
  ".agents/skills/check/SKILL.md",
  resolvePlaceholders(tmpl, geminiCtx),
);
// → byte-different SKILL.md from the same template; whoever runs last wins
```

**Correct**:

```typescript
files.set(
  ".agents/skills/check/SKILL.md",
  resolvePlaceholdersNeutral(tmpl, ctx),
);
// → byte-identical regardless of which configurator wrote it
```

**Kiro JSON agent pattern** (Kiro):

| Directory                     | Contents                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `src/templates/kiro/`         | Root directory                                                                       |
| `src/templates/kiro/index.ts` | Uses `createTemplateReader(import.meta.url)` — exports agents via `listJsonAgents()` |
| `src/templates/kiro/agents/`  | Agent definitions (`.json` files)                                                    |

> Note: Kiro is unique in using JSON format for agent definitions (not Markdown). The `createTemplateReader()` factory provides `listJsonAgents()` specifically for this. Skills are generated from `common/` templates via `resolveAllAsSkills()`.

**Workflows pattern** (Kilo):

| Directory               | Contents                                           |
| ----------------------- | -------------------------------------------------- |
| (no template directory) | Kilo generates from `common/` templates at runtime |

> Note: Kilo uses `resolveCommands()` + `resolveSkills()` to generate workflows and skills. No physical template files needed.

**Workflows pattern** (Antigravity):

| Directory               | Contents                                         |
| ----------------------- | ------------------------------------------------ |
| (no template directory) | Antigravity derives from Codex skills at runtime |

> Note: Antigravity has no physical template files. `collectAntigravityTemplates()` (`antigravity.ts:9-15`) is a single `collectBothTemplates()` call against `src/templates/common/` — commands become `.agent/workflows/{name}.md`, skills become `.agent/skills/trellis-{name}/SKILL.md`. **There is no coupling to Codex**; `.codex/skills/` holds only user content and deleting Trellis's Codex skill templates (2026-08-05) changed nothing here. The config dir is `.agent/workflows` with `.agent/skills` as an extra managed path. Workflows are triggered with `/workflow-name` slash commands.

**Copilot pattern** (prompts + hooks):

| Directory                          | Contents                            |
| ---------------------------------- | ----------------------------------- |
| `src/templates/copilot/`           | Root directory                      |
| `src/templates/copilot/index.ts`   | Export functions for prompts, hooks |
| `src/templates/copilot/prompts/`   | Prompt files (`.prompt.md`)         |
| `src/templates/copilot/hooks/`     | Hook scripts (`.py` files)          |
| `src/templates/copilot/hooks.json` | Hooks configuration                 |

> Note: Copilot uses `.prompt.md` format for commands (not plain `.md`). Hooks use `hooks.json` (not `settings.json`).
>
> SessionStart status: Microsoft's [VS Code Agent hooks docs](https://code.visualstudio.com/docs/copilot/customization/hooks) (preview, documented since VS Code 1.110 in Feb 2026) define `SessionStart.hookSpecificOutput.additionalContext` as the field that injects context into the agent's conversation. Trellis's `copilot/hooks/session-start.py` emits this spec-compliant shape. Whether Copilot consumes `additionalContext` depends on the user's installed VS Code and Copilot versions, which is outside Trellis's control — do not re-introduce a hardcoded `systemMessage` claiming Copilot ignores hook output (see GitHub #248). Copilot remains a class-2 (pull-based) platform for sub-agent context delivery until end-to-end consumption is verified.

**Droid pattern** (droids + settings):

| Directory                           | Contents                                                                |
| ----------------------------------- | ----------------------------------------------------------------------- |
| `src/templates/droid/`              | Root directory                                                          |
| `src/templates/droid/index.ts`      | Uses `createTemplateReader(import.meta.url)` — exports droids, settings |
| `src/templates/droid/droids/`       | Droid definitions (`.md` files — implement, check, research)            |
| `src/templates/droid/settings.json` | Droid settings                                                          |

> Note: Droid uses "droids" terminology instead of "agents" but follows the same pattern — `collectDroidTemplates()` sets `.factory/droids/{name}.md` entries directly from `getAllDroids()`.

**Devin pattern** (no template directory):

| Directory               | Contents                                                           |
| ----------------------- | ------------------------------------------------------------------ |
| (no template directory) | Devin generates entirely from `common/` templates |

> Note: `collectDevinTemplates()` (`devin.ts:10-16`) is one `collectBothTemplates()` call — `resolveCommands()` for `.devin/workflows/trellis-{name}.md`, `resolveSkills()` for `.devin/skills/`. Devin gets **no shared hooks at all**: it is not a key in `SHARED_HOOKS_BY_PLATFORM` and has no hook surface. No platform-specific template files needed.

**Required commands/skills**: All platforms must include the following (adapted to each platform's format). Content comes from `src/templates/common/`:

| Type    | Name          | Purpose                                                    | Required |
| ------- | ------------- | ---------------------------------------------------------- | -------- |
| Command | `start`       | Session initialization                                     | Yes      |
| Command | `finish-work` | Pre-commit checklist                                       | Yes      |
| Skill   | `before-dev`  | Read development guidelines (auto-discovers package specs) | Yes      |
| Skill   | `brainstorm`  | Requirements discovery                                     | Yes      |
| Skill   | `check`       | Check code quality (auto-discovers relevant specs)         | Yes      |
| Skill   | `break-loop`  | Post-debug analysis                                        | Yes      |
| Skill   | `update-spec` | Update code-spec docs                                      | Yes      |

> **Rule**: When a new command/single-file workflow skill is added, it is added to `src/templates/common/commands/` or `src/templates/common/skills/` — ALL platforms pick it up automatically via `resolveCommands()` / `resolveSkills()` / `resolveAllAsSkills()`. Check `src/templates/common/` as the reference source.

**Bundled built-in skills**: Multi-file skills with references/assets live under `src/templates/common/bundled-skills/<skill-name>/` and are installed through the same platform skill roots as workflow skills.

#### Scenario: Multi-file bundled skills

##### 1. Scope / Trigger

Use bundled skills when a built-in skill needs files beyond `SKILL.md`, such as `references/`, examples, or assets. Do not flatten large reference trees into `src/templates/common/skills/*.md`; single-file workflow skills stay there, while multi-file built-ins use `src/templates/common/bundled-skills/<skill-name>/`.

##### 2. Signatures

| Helper                                                    | Contract                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `getBundledSkillTemplates()`                              | Recursively reads `bundled-skills/*/` and returns POSIX relative file paths under each skill directory |
| `resolveBundledSkills(ctx)`                               | Resolves placeholders neutrally (`resolvePlaceholdersNeutral`, stripping `--platform {{CLI_FLAG}}`) without adding frontmatter; bundled `SKILL.md` already owns frontmatter |
| `collectSkillTemplates(skillRoot, skills, bundledSkills)` | Returns single-file workflow skills **and** bundled skill files as map entries under `skillRoot`       |

##### 3. Contracts

- Bundled skill source path: `src/templates/common/bundled-skills/<skill-name>/`.
- Bundled skill target path: `<platform-skill-root>/<skill-name>/<relative-file>`.
- `SKILL.md` inside a bundled skill owns its own YAML frontmatter; `wrapWithSkillFrontmatter()` must not be applied to bundled files.
- Relative file paths returned from the common template reader are POSIX-style, stable, and relative to the skill directory.
- `collectTemplates()` is the single description; `configure` writes it. Bundled skill files are covered by that guarantee automatically.

##### 4. Validation & Error Matrix

| Condition                                                            | Expected behavior                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Bundled skill directory is missing                                   | Return no bundled skills; single-file workflow skill generation continues |
| Bundled skill has nested references                                  | Preserve the nested relative path under every platform skill root         |
| Bundled `SKILL.md` contains placeholders                             | Resolve placeholders with the platform `TemplateContext`                  |
| Platform omits `bundledSkills` from its `collectSkillTemplates()` call | That platform silently ships none of them. The parity oracle cannot see this — both paths agree, they just agree on the wrong set — so `test/templates/<platform>.test.ts` has to assert one bundled file by name |
| Bundled file path uses OS-specific separators                        | Normalize to POSIX relative paths before adding to template maps          |

##### 5. Good/Base/Bad Cases

- Good: `trellis-meta` installs as `<platform-skill-root>/trellis-meta/SKILL.md` plus `references/**`, and `collectPlatformTemplates(platform)` returns the same files.
- Base: no bundled skills exist; existing `resolveSkills()` / `resolveAllAsSkills()` behavior remains unchanged.
- Bad: platform-specific configurators copy `trellis-meta` manually, creating a second installer that update hash tracking can miss.

##### 6. Tests Required

- Init integration test proving at least Claude and Codex write `trellis-meta/SKILL.md` plus one reference file.
- Configurator test proving configured files are byte-for-byte equal to `collectPlatformTemplates()` for every platform that writes skills.
- Regression test proving `.trellis/.template-hashes.json` includes bundled skill reference files after init.
- Release smoke test when a changelog or docs page claims the skill is
  bundled: build the CLI, verify the skill appears in `npm pack --dry-run
--json` under `dist/templates/common/bundled-skills/<skill>/`, then run the
  built binary in a fresh temp repository and confirm both generated skill
  files and `.trellis/.template-hashes.json` contain the skill paths.

##### 7. Wrong vs Correct

Wrong:

```typescript
files.set(".claude/skills/trellis-meta/SKILL.md", metaSkillContent);
```

Correct:

```typescript
for (const [filePath, content] of collectSkillTemplates(
  skillRoot,
  resolveSkills(ctx),
  resolveBundledSkills(ctx),
)) {
  files.set(filePath, content);
}
```

**Rule**: Do not add a parallel installer for built-in multi-file skills. Every bundled file reaches disk through the platform's one template map, so `.trellis/.template-hashes.json` tracks it automatically. The failure this rule still guards is the quiet one: forgetting the third argument, which ships zero bundled skills on that platform with no test failure. Cover it with one reference file by name (for example `trellis-meta/references/core/template-pipeline.md`) in `test/templates/<platform>.test.ts`.

**Release rule**: A bundled skill is not release-ready until it has passed the
source, dist, generated-files, and update-tracking chain:
`src/templates/common/bundled-skills/<skill>/` ->
`dist/templates/common/bundled-skills/<skill>/` -> platform skill roots after
built-binary `trellis init` -> `.trellis/.template-hashes.json` -> built-binary
`trellis update --dry-run` with no pending changes.
