# Platform Integration — Bootstrap, Common Mistakes & Reference PRs

## Bootstrap & Joiner Task Auto-Generation

`trellis init` dispatches first-session onboarding from two filesystem flags:

| `.trellis/` exists? | `.trellis/.developer` exists? | Meaning | Task generated |
| --- | --- | --- | --- |
| no | n/a | First-time `init` on this project | `00-bootstrap-guidelines` (creator) |
| yes | no | Fresh clone / first init on this checkout | `00-join-<slug>` (joiner) |
| yes | yes | Same developer re-running init | none (no-op) |

**Signal decision**: `.trellis/.developer` (gitignored via template `gitignore.txt`) is the per-checkout onboarding signal — never use `.trellis/workspace/<name>/`, which is committed to git and already exists on fresh clones. Same developer on a second machine intentionally receives a joiner task.

### Two-Point Wiring Gotcha (`handleReinit`)

`init()` in `packages/cli/src/commands/init.ts` short-circuits into `handleReinit()` when `.trellis/` exists and neither `--force` nor `--skip-existing` is passed. Any init-time trigger MUST be wired in **both** places, snapshotting `.developer` existence *before* `init_developer.py` writes it:

1. **Main dispatch** (end of `init()`): reached on first init or with `--force` / `--skip-existing`.
2. **Re-init fast path** (`handleReinit` → `doAddDeveloper` / `doAddPlatforms`): reached by default `trellis init --user <name>`.

Integration tests MUST cover the default path **without** `force: true` — tests passing `{ force: true }` bypass `handleReinit` entirely.

## Common Mistakes

| Mistake / Symptom | Root Cause & Fix |
| --- | --- |
| `init` configures platform, `update` ignores it | `collectTemplates` is optional on `PlatformFunctions`. Always register `{platform}: fromTemplates(collect{Platform}Templates)` in `src/configurators/index.ts`. |
| Python scripts fail with "Unsupported platform" | Add explicit platform branches in `cli_adapter.py` (`Platform` literal, `config_dir_name`, `get_cli_adapter()`, etc. — no exhaustive check). |
| Missing `--{platform}` CLI flag or `InitOptions` field | Static declarations cannot derive from registry; update `src/cli/index.ts` and `src/commands/init.ts` (`_AssertCliFlagsInOptions` checks `InitOptions`). |
| `dist/` build copies compiled `.js` / `.d.ts` / `.js.map` | Prefer explicit file maps over directory walking. The two walkers (`claude.ts`, `opencode.ts`) maintain separate `EXCLUDE_PATTERNS` — OpenCode intentionally keeps real `.js` plugin files while excluding `.js.map` / `.d.ts`. |
| `trellis update` rewrites unchanged hooks/settings every run | `collect{Platform}Templates()` omitted `resolvePlaceholders()` so `{{PYTHON_CMD}}` stayed literal. Resolve `{{...}}` when building the map (`python3`→`python` rewrite is handled centrally by `renderTemplateMap`). |
| Fresh opted-in `settings.json` flagged dirty by `update` | Init inserted a key (e.g., `statusLine`) at a hand-picked position while update preservation (`preserveExistingClaudeStatusLine()`) does parse→assign→stringify. Both paths must serialize identically (key order is part of the contract); assert byte-identity, not deep equality. |
| `update` always reports a "new file" after fresh init | `collectTemplateFiles()` in `update.ts` lists a file init never creates; keep both aligned. |
| Pure backend/frontend project gets unwanted spec dirs recreated by `update` | Init gates `spec/backend/` and `spec/frontend/` by `projectType` (`backend` / `frontend` / `fullstack` / `unknown`); `update.ts` must wrap those blocks in `fs.existsSync()` checks. |
| PRD assumes unverified platform capability | Research official docs/repos before finalizing a new-platform PRD (commands vs skills, directory layout, invocation trigger). |
| Command/skill edited in platform template instead of `common/` | Single source of truth is `src/templates/common/{commands,skills}/` (derived via `resolveCommands()` / `resolveSkills()` / `resolveAllAsSkills()`). |
| Stale source-platform mentions after copy | Search-and-replace platform names, slash command syntax, and config dir prefixes (`.claude/` vs `.qoder/`) when adapting templates. |
| Duplicated Python hook scripts instead of shared hooks | Add platform to `SHARED_HOOKS_BY_PLATFORM` and call `collectSharedHooks()` AND wire its config template invocation (only Codex and Copilot bundle their own `session-start.py`). |
| Template references `debug.jsonl` / `plan.jsonl` | Only `implement.jsonl` and `check.jsonl` exist; debug/plan/dispatch agents were removed. |
| `EISDIR` crash from `__pycache__` in template hooks | Running Python hooks directly from `src/templates/` creates `__pycache__/`. Never execute inside `src/templates/`; run temp/installed copies and clean `rm -rf src/templates/*/hooks/__pycache__`. |
| Codex template copied from repo `.agents/skills` | Always source from `src/templates/{platform}/...`, never project runtime directories. |
| Wrong command format in templates | Verify host command syntax (`.md`, `.toml`, `.prompt.md`, `/trellis:xxx`, `$name`) and update all references. |

## Reference PRs / Patterns

| Reference | Platform | Pattern |
| --- | --- | --- |
| `feat/gemini` | Gemini CLI | Agents + shared hooks; first non-Markdown command config (TOML) |
| `main` | Antigravity | Single `collectBothTemplates()` from `common/` (no template dir, no Codex coupling) |
| `#71` | Qoder | Skills with YAML frontmatter |
| `feat/v0.5.0-beta` | All platforms | Unified `common/` templates + shared hooks + `createTemplateReader()` |
| `04-21-bootstrap-onboard-gap` | n/a | Three-branch init dispatch + `.developer` signal + `handleReinit` two-point wiring |
