# Platform Integration — Checklist (Neutral `.agents/skills` & Bundled Skills)

## Neutral Placeholder Resolution for `.agents/skills/`

`.agents/skills/` is a **shared destination** written by multiple configurators (Codex, Gemini CLI 0.40+, Pi, Kimi Code, future agentskills.io hosts). Per-platform `{{CMD_REF:name}}` substitution (`$name` vs `/trellis:name`) produces byte-different files for the same path → last-writer-wins collisions and `.template-hashes.json` churn.

- **MUST** render everything written under `.agents/skills/` via `resolvePlaceholdersNeutral()` (in `src/configurators/shared.ts`), which turns `{{CMD_REF:name}}` into `` `name` (Trellis command) ``.
- Per-platform private skill dirs (`.claude/skills/`, `.cursor/skills/`, `.qoder/skills/`, `.zcode/skills/`) keep `resolvePlaceholders()` so slash prefixes stay native.
- Command-as-skill fallback files under `.agents/skills/` (`trellis-start`, `trellis-continue`, `trellis-finish-work` via `resolveAllAsSkillsNeutral()`) may still resolve `{{CLI_FLAG}}` / `{{PYTHON_CMD}}`, while keeping `{{CMD_REF}}` neutralized.
- Platforms with private command/skill roots must NOT write `.agents/skills/` (e.g., ZCode writes `.zcode/skills/` and `.zcode/commands/trellis/*.md`).

## Platform-Specific Template Patterns

| Platform | Source dir | Output shape / Key note |
| --- | --- | --- |
| Kiro | `src/templates/kiro/` (`agents/*.json`) | Unique JSON agents via `createTemplateReader().listJsonAgents()`; skills generated via `resolveAllAsSkills()` |
| Kilo | (none — `common/` only) | `resolveCommands()` + `resolveSkills()` generate workflows and skills |
| Antigravity | (none — `common/` only) + custom agents | `collectAntigravityTemplates()` calls `collectBothTemplates()` against `common/` (commands → `.agent/workflows/{name}.md`, skills → `.agent/skills/trellis-{name}/SKILL.md`); no Codex coupling |
| Copilot | `src/templates/copilot/` (`prompts/*.prompt.md`, `hooks/*.py`, `hooks.json`) | Uses `.prompt.md` and `hooks.json`. Emits VS Code `SessionStart.hookSpecificOutput.additionalContext` (no hardcoded `systemMessage` claiming Copilot ignores hooks); class-2 pull-based for sub-agents until verified end-to-end |
| Droid | `src/templates/droid/` (`droids/*.md`, `settings.json`) | Uses "droids" terminology; writes `.factory/droids/{name}.md` |
| Devin | (none — `common/` only) | `collectDevinTemplates()` writes `.devin/workflows/trellis-{name}.md` and `.devin/skills/`; no hooks (absent from `SHARED_HOOKS_BY_PLATFORM`) |

## Required Common Commands & Skills

All platforms derive these from `src/templates/common/` (`commands/` or `skills/`) automatically via `resolveCommands()` / `resolveSkills()` / `resolveAllAsSkills()` — add new single-file commands/skills in `common/`, never in per-platform copies:

- **Commands**: `start` (session init), `finish-work` (pre-commit checklist).
- **Skills**: `before-dev` (package spec discovery), `brainstorm` (requirements), `check` (quality check), `break-loop` (post-debug), `update-spec` (spec docs).

## Multi-File Bundled Skills

Multi-file skills with `references/`, examples, or assets live under `src/templates/common/bundled-skills/<skill-name>/` — do not flatten large reference trees into `common/skills/*.md`.

| Helper | Contract |
| --- | --- |
| `getBundledSkillTemplates()` | Recursively reads `bundled-skills/*/` returning POSIX relative paths |
| `resolveBundledSkills(ctx)` | Applies `resolvePlaceholdersNeutral()` (stripping `--platform {{CLI_FLAG}}`) without adding frontmatter — bundled `SKILL.md` owns its YAML frontmatter |
| `collectSkillTemplates(skillRoot, skills, bundledSkills)` | Emits both single-file workflow skills and bundled skill files under `<skillRoot>/<skill-name>/<relative-file>` |

Contracts:
- Never add a parallel installer for bundled skills; every file must flow through the platform's single `collectTemplates()` map so `.trellis/.template-hashes.json` tracks it automatically.
- Normalize path separators to POSIX before inserting into template maps.
- Missing `bundled-skills/` degrades cleanly to zero bundled skills without breaking single-file workflow skills.
- **Silent-omission guard**: omitting the third `bundledSkills` argument ships zero bundled skills with parity still passing (both init and update agree on the wrong set). Assert at least one concrete reference file (e.g., `trellis-meta/references/core/template-pipeline.md`) in `test/templates/<platform>.test.ts`.
- **Release chain**: verify `src/templates/common/bundled-skills/<skill>/` → `dist/templates/common/bundled-skills/<skill>/` (in `npm pack --dry-run --json`) → built-binary `trellis init` output → `.trellis/.template-hashes.json` → `trellis update --dry-run` with zero pending changes.
