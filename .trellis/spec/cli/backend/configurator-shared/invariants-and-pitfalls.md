# Configurator Shared Helpers — Placeholders, Invariants & Pitfalls

## Placeholder Substitution

All substitution happens at template-write time (`init` / `update`) — no runtime `{{…}}` remains on disk.

| Placeholder | Source | Resolved by | Notes |
|-------------|--------|-------------|-------|
| `{{PYTHON_CMD}}` | `getPythonCommandForPlatform()` | both renderers + `replacePythonCommandLiterals` | Tests must call `resetResolvedPythonCommand()` |
| `{{CMD_REF:name}}` | `ctx.cmdRefPrefix` | `resolvePlaceholders` / `resolvePlaceholdersNeutral` (`` `name` (Trellis command) ``) | Use neutral form for `.agents/skills/` |
| `{{EXECUTOR_AI}}` | `ctx.executorAI` | both | Executor description |
| `{{USER_ACTION_LABEL}}` | `ctx.userActionLabel` | both | e.g. `"in chat"` |
| `{{CLI_FLAG}}` | `ctx.cliFlag` | both | e.g. `claude`, `codex` |
| `{{#AGENT_CAPABLE}}` / `{{^AGENT_CAPABLE}}` | `ctx.agentCapable` | both | Kept iff true / false |
| `{{#HAS_HOOKS}}` / `{{^HAS_HOOKS}}` | `ctx.hasHooks` | both | Kept iff true / false |

Adding a placeholder requires 3 updates in `shared.ts`: regex constant, `resolvePlaceholders`, and `resolvePlaceholdersNeutral` (missing the neutral renderer silently breaks `.agents/skills/`). Both renderers collapse `\n{3,}` → `\n\n` via `RE_BLANK_LINES`.

---

## Cross-Configurator Invariants

- Describe each platform's file set **once** in `collect<Platform>Templates()`.
- `replacePythonCommandLiterals` runs once per map in `renderTemplateMap` (both `writeTemplateMap` and `collectPlatformTemplates` go through it).
- `.agents/skills/` writes MUST use `resolvePlaceholdersNeutral`; private skill roots keep `resolvePlaceholders`.
- Class-2 platforms apply `applyPullBasedPreludeMarkdown` / `Toml` to `trellis-implement` and `trellis-check` only (`research` excluded); wording comes solely from `buildPullBasedPrelude`.
- `start.md` is filtered only when `agentCapable && hasHooks`. Never call `getCommandTemplates()` directly and never invent per-platform "filter start" helpers (Pi's `resolveCommands({ ...piCtx, hasHooks: false })` is the sole approved fallback).
- Register every skill/command description in `SKILL_DESCRIPTIONS` / `COMMAND_DESCRIPTIONS` (wrapper throws if missing).
- Bundled skills already own frontmatter — never apply `wrapWithSkillFrontmatter` to `resolveBundledSkills`; pass as 3rd arg to `collectSkillTemplates`.
- Hook entries come strictly from `collectSharedHooks(hooksPath, platform)` (driven by `SHARED_HOOKS_BY_PLATFORM`).

---

## Boundaries (`configurators/shared.ts`)

Does NOT: encode platform layout paths, read user input/flags, touch the network, mutate `types/ai-tools.ts:AI_TOOLS`, decide `agentCapable`/`hasHooks`, touch user-owned paths (`.trellis/spec/`, `.developer`, `tasks/`, `workspace/`, `.current-task`), or cache any module state besides `resolvedPythonCommand`.

---

## Common Pitfalls

- **Platform-specific helpers in `shared.ts`**: keep single-platform wrappers (e.g., `wrapClaudeAgent`) in `configurators/<platform>.ts`; promote only when a second configurator needs them.
- **Non-neutral `.agents/skills/` writes**: using `resolvePlaceholders` breaks byte-identity across shared writers; use `resolvePlaceholdersNeutral` / `resolveSkillsNeutral` / `resolveAllAsSkillsNeutral`.
- **Re-listing files in `configure`**: extra `writeFile` calls become invisible to `update`/`uninstall` and fail `platforms.test.ts`. Put files in `collect<Platform>Templates()`.
- **Calling `getCommandTemplates()` directly**: re-introduces `start.md` on hook-bearing platforms and skips placeholder resolution; use `resolveCommands(ctx)`.
- **Unresolved `python3` outside template maps**: non-map writers (e.g., `configurators/workflow.ts`) must call `replacePythonCommandLiterals(...)` explicitly so Windows hosts don't break.
- **Missing `SKILL_DESCRIPTIONS` entry**: add description + regression test asserting `wrapWithSkillFrontmatter` does not throw.
- **Prelude on `research` or class-1 platforms**: use `applyPullBasedPreludeMarkdown` (skips `research`), never manual `injectPullBasedPreludeMarkdown`; never run it on hook-inject class-1 platforms (duplicates context).
- **Reading `process.platform` directly**: ignores the resolved host probe cache (breaks `py -3` on Windows); always call `getPythonCommandForPlatform()`.
- **Extra module-scope caches**: pass derived values via arguments; keep `resolvedPythonCommand` as the sole module-level `let`.

---

## Test Conventions

- `test/configurators/index.test.ts`: renderers, neutral parity, conditional blocks, `start` filtering, missing-description throw.
- `test/configurators/platforms.test.ts`: registry-wide `configure` ⟷ `collectTemplates` parity oracle (both directions, default + Windows python, empty dirs, idempotency).
- `test/regression.test.ts`: issue gates (pull-based prelude alignment, `.agents/skills/` byte-identity, Codex `trellis-start`).
- `test/templates/<platform>.test.ts`: per-platform resolver output assertions.

When adding a helper: add unit tests in `index.test.ts`, extend both renderers if adding a placeholder, and run `pnpm test`. When removing a helper: delete all call sites in `packages/cli/src/configurators/` first, remove from `shared.ts`, then run `pnpm typecheck && pnpm test`.
