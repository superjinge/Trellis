# Configurator Shared Helpers — Placeholders, Invariants & Pitfalls

## Placeholder substitution semantics

Resolution happens **at template-write time** (`trellis init`, `trellis update`). There are no runtime placeholders — by the time a hook script or agent definition is written to disk, every `{{…}}` is gone.

### Substitution table

| Placeholder | Source | Resolved by | Notes |
|-------------|--------|-------------|-------|
| `{{PYTHON_CMD}}` | `getPythonCommandForPlatform()` | `resolvePlaceholders`, `resolvePlaceholdersNeutral`, `replacePythonCommandLiterals` (line-wise, applied additionally on every write) | Init resolves once after probing host; tests must `resetResolvedPythonCommand()` |
| `{{CMD_REF:name}}` | `ctx.cmdRefPrefix` | `resolvePlaceholders` (per-platform) / `resolvePlaceholdersNeutral` (`` `name` (Trellis command) ``) | Use neutral form for any `.agents/skills/` write |
| `{{EXECUTOR_AI}}` | `ctx.executorAI` | both renderers | Description of the AI executor for prompt prose |
| `{{USER_ACTION_LABEL}}` | `ctx.userActionLabel` | both renderers | UI label, e.g. "in chat" |
| `{{CLI_FLAG}}` | `ctx.cliFlag` | both renderers | E.g. `claude`, `codex`, used in `--platform` examples |
| `{{#AGENT_CAPABLE}}…{{/AGENT_CAPABLE}}` | `ctx.agentCapable` | both renderers | Block kept iff true |
| `{{^AGENT_CAPABLE}}…{{/AGENT_CAPABLE}}` | `ctx.agentCapable` | both renderers | Block kept iff false |
| `{{#HAS_HOOKS}}…{{/HAS_HOOKS}}` | `ctx.hasHooks` | both renderers | Block kept iff true |
| `{{^HAS_HOOKS}}…{{/HAS_HOOKS}}` | `ctx.hasHooks` | both renderers | Block kept iff false |

Adding a new placeholder requires three changes — the regex constant at the top of `shared.ts`, a substitution in `resolvePlaceholders`, and the same in `resolvePlaceholdersNeutral`. Forgetting the neutral renderer is a silent bug for any platform writing into `.agents/skills/`.

### Conditional block cleanup

After conditional blocks are stripped, both renderers run `RE_BLANK_LINES = /\n{3,}/g` → `\n\n` to collapse the empty regions that removed blocks leave behind. This means templates can use `{{#FLAG}}…{{/FLAG}}` separated from surrounding prose by blank lines without producing 5-line gaps when the flag is false.

---

## Cross-configurator invariants

Configurators must respect these. They are not enforced by types; tests in `test/configurators/` and `test/regression.test.ts` catch most violations.

- **A platform's file set is described once.** `collect<Platform>Templates()` is that description; `configure` writes it. See "Template maps" above for the full contract, the three permitted residuals, and the parity oracle that enforces it in both directions.
- **`replacePythonCommandLiterals` runs once per map, in `renderTemplateMap`.** Both `writeTemplateMap` (init) and `collectPlatformTemplates` (update) go through it, so the rewrite cannot land on one path only. A configurator that calls it per entry is either wrapping the value in another encoding (`snow.ts:85`) or duplicating work — the rewrite is idempotent, so the duplicate is harmless but pointless.
- **`.agents/skills/` writes use `resolvePlaceholdersNeutral`.** See `platform-integration.md` "Rule: `.agents/skills/` writes use `resolvePlaceholdersNeutral()`". Per-platform skill roots (`.claude/skills/`, `.qoder/skills/`, etc.) keep using `resolvePlaceholders`.
- **Class-2 agent definitions carry the pull-based prelude.** `applyPullBasedPreludeMarkdown` / `applyPullBasedPreludeToml` must run on every class-2 platform's `trellis-implement` and `trellis-check` definitions (research is intentionally exempt).
- **Pull-based prelude wording is the same on every class-2 platform.** They all call `buildPullBasedPrelude`. A platform that hand-rolls its own prelude breaks the cross-platform contract documented in `platform-integration.md` "Active task discovery on class-2 platforms".
- **`start.md` is filtered only on `agentCapable && hasHooks` platforms.** `filterCommands` is private; `resolveCommands` / `resolveAllAsSkills` / `resolveAllAsSkillsNeutral` apply it. The filter intentionally keeps `start` when `hasHooks=false` (Codex / ZCode / OpenCode / Reasonix) — those platforms have no SessionStart-style hook to inject opening context, so users need an invocable `start`. Configurators must not bypass these resolvers and call `getCommandTemplates()` directly — that re-introduces `start` on hook-bearing platforms that don't need it. Inversely, **a configurator must not re-implement its own "filter start" rule** — that's how the 0.5.5 → 0.6.4 Codex special-case helper (`resolveCodexTrellisStartSkill`) leaked into the codebase and stayed there for three release lines. Pi is the only approved prompt fallback exception, and it still obtains `start` through `resolveCommands` with the Pi context adjusted to `hasHooks: false`.
- **Skill / command descriptions live in `SKILL_DESCRIPTIONS` / `COMMAND_DESCRIPTIONS`.** Adding a workflow skill or palette command requires adding the description here; the wrapper helpers throw at init if the description is missing.
- **Bundled skills already own frontmatter.** `wrapWithSkillFrontmatter` must not be applied to `resolveBundledSkills` output. `collectSkillTemplates` takes bundled files as a separate third argument for this reason.
- **Hooks dir entries come from `collectSharedHooks(hooksPath, platform)`.** The `platform` arg drives the per-platform inclusion list from `SHARED_HOOKS_BY_PLATFORM` — configurators must not pass an arbitrary file list of their own, because that table is also what `shared-hooks.test.ts` checks the platform's hook config against. Class-2 platforms are simply absent from `inject-subagent-context.py`'s entry.

---

## Boundaries

`configurators/shared.ts` does not:

- **Encode platform-specific layout.** Where each platform writes (`.claude/`, `.codex/`, `.gemini/`, etc.) is decided by the per-platform configurator. Shared helpers take a `dir` argument and don't compute it.
- **Read user input.** Init prompts, `--user`, `--force` flags, project-type detection — all in `commands/init.ts` and the platform configurator's body.
- **Touch the network.** No template fetching; no version probing. Everything operates on bundled templates loaded from `templates/common/index.ts` and `templates/shared-hooks/index.ts`.
- **Mutate the registry.** `types/ai-tools.ts:AI_TOOLS` is read-only from this file. Adding a platform updates the registry first, then the configurator file consumes it.
- **Decide capability flags.** `agentCapable` / `hasHooks` come from the `TemplateContext` constructed in `configurators/index.ts`; shared helpers only read them.
- **Touch user-owned spec content.** `.trellis/spec/`, `.trellis/.developer`, `.trellis/tasks/`, `.trellis/workspace/`, `.trellis/.current-task` are protected paths owned by `commands/update.ts` migration logic, not by configurators.
- **Cache anything other than the resolved Python command.** The single piece of module state (`resolvedPythonCommand`) exists because init runs once and configurators are called repeatedly afterward. Anything else with cross-call lifetime belongs at the `commands/init.ts` call site, not here.

---

## Common pitfalls

### Adding platform-specific behavior to `shared.ts`

Wrong:

```typescript
// In shared.ts
export function wrapClaudeAgent(name: string, content: string): string {
  return `---\nname: ${name}\ntype: claude-agent\n---\n${content}`;
}
```

Correct: that wrapping belongs in `configurators/claude.ts:configureClaude`. Only promote helpers to `shared.ts` when a second configurator needs them.

### Forgetting the neutral renderer for `.agents/skills/`

Wrong:

```typescript
// In configurators/codex.ts
files.set(".agents/skills/check/SKILL.md", resolvePlaceholders(tmpl, ctx));
```

Correct:

```typescript
files.set(".agents/skills/check/SKILL.md", resolvePlaceholdersNeutral(tmpl, ctx));
```

Or call `resolveSkillsNeutral(ctx)` / `resolveAllAsSkillsNeutral(ctx)`. The neutral renderer makes byte-identity hold across platforms that target the same path.

### Re-listing a platform's files inside `configure`

Wrong:

```typescript
export async function configureFoo(cwd: string): Promise<void> {
  await writeTemplateMap(cwd, collectFooTemplates());
  // "just one more file"
  await writeFile(path.join(cwd, ".foo/extra.json"), getExtra());
}
```

Correct: put `.foo/extra.json` in `collectFooTemplates()` and delete the extra write. A residual runs *after* the writer and does something a `Map<path, content>` cannot express — it never adds a file. See "Template maps" above; the parity oracle in `test/configurators/platforms.test.ts` fails on this exact shape.

### Calling `getCommandTemplates()` directly in a configurator

Wrong:

```typescript
for (const cmd of getCommandTemplates()) {   // includes start.md unconditionally
  files.set(`.foo/commands/${cmd.name}.md`, cmd.content);
}
```

Correct:

```typescript
for (const cmd of resolveCommands(ctx)) {
  files.set(`.foo/commands/${cmd.name}.md`, cmd.content);
}
```

`resolveCommands` filters `start` only for `agentCapable && hasHooks` platforms and runs `resolvePlaceholders`. Direct iteration re-introduces `start` on platforms that don't need it (hook-bearing ones) and skips placeholder resolution.

Pi-specific fallback:

```typescript
const start = resolveCommands({ ...piCtx, hasHooks: false }).find(
  (command) => command.name === "start",
);
```

This is allowed only because Pi's `session_start` event cannot inject model-visible context. Keep the fallback in Pi's configurator, not in shared filtering logic.

### Forgetting `replacePythonCommandLiterals` in a write outside a template map

Platform configurators can't hit this any more — everything they emit goes through `renderTemplateMap`. It still applies to writers that don't produce a platform map, `configurators/workflow.ts` being the one in the tree.

Wrong:

```typescript
// configurators/workflow.ts — writing .trellis/ content directly
await writeFile(path.join(cwd, PATHS.WORKFLOW_GUIDE_FILE), workflowMd);
```

Correct:

```typescript
await writeFile(
  path.join(cwd, PATHS.WORKFLOW_GUIDE_FILE),
  replacePythonCommandLiterals(workflowMd),
);
```

If init writes `python3` but the host is Windows where `python3` doesn't exist, the script silently fails at runtime. The rewrite is idempotent, so calling it on content that will also pass through `renderTemplateMap` is harmless.

### Missing skill / command description

Wrong: adding a new skill template under `templates/common/skills/foo.md` without registering its description.

Correct: edit `SKILL_DESCRIPTIONS` in `configurators/shared.ts` to add the new entry, then add a regression test asserting `wrapWithSkillFrontmatter("trellis-foo", "...")` does not throw. The throw at init time is the safety net that prevents shipping a skill the AI matcher can never trigger.

### Applying prelude to research

Wrong:

```typescript
// In collectGeminiTemplates, by hand
for (const agent of agents) {
  agent.content = injectPullBasedPreludeMarkdown(agent.content, "implement");
}
```

This applies the prelude even to `trellis-research`, which doesn't have an active task to load. Correct: use `applyPullBasedPreludeMarkdown(agents)` — `detectSubAgentType` returns `null` for research, so the helper passes it through unchanged.

### Class-1 platform calling `applyPullBasedPreludeMarkdown`

Wrong: a hook-inject platform (Claude, Cursor, CodeBuddy, OpenCode, Kiro, Droid) running `applyPullBasedPreludeMarkdown` on its agent definitions.

Correct: hook-inject platforms inject context via `inject-subagent-context.py` (or OpenCode's plugin). Adding the prelude to the agent definition duplicates the context payload — once via the hook prompt mutation and once via the agent's startup self-load. Only class-2 platforms apply the prelude.

### Reading `process.platform` directly inside a configurator helper

Wrong:

```typescript
// In a per-platform configurator
const pythonCmd = process.platform === "win32" ? "python" : "python3";
```

Correct:

```typescript
const pythonCmd = getPythonCommandForPlatform();
```

`process.platform` ignores the resolved-cache that init populates. On a Windows host where init resolved to `py -3`, the wrong form writes `python` literally and fails at runtime.

### Caching at module scope

Wrong: adding a second module-level `let` in `shared.ts` to memoize anything other than the resolved Python command.

Correct: configurators are called from `configurators/index.ts:configurePlatform` and `configurators/index.ts:collectPlatformTemplates`. Pass derived values through arguments. The only module state in this file is `resolvedPythonCommand`, and that exists because init runs in a separate process boundary from the configurator-driven test runs that exercise rendering without init.

---

## Test conventions

Most behavior here is covered by:

- `test/configurators/index.test.ts` — exercises `resolvePlaceholders`, `resolvePlaceholdersNeutral`, conditional blocks, `start` filtering, `wrapWithSkillFrontmatter` throw-on-missing-description.
- `test/configurators/platforms.test.ts` — the whole-registry `configure` ⟷ `collectTemplates` parity oracle (both directions, both rendering modes, empty dirs, idempotency) plus per-platform content checks.
- `test/regression.test.ts` — historical issue gates: pull-based prelude alignment between write/collect (issue #225); `.agents/skills/` neutral rendering byte-identity; Codex `trellis-start` skill present after both init and update.
- `test/templates/<platform>.test.ts` — that the relevant resolver returns the expected set for each platform.

When adding a new helper to `shared.ts`:

1. Add a unit test in `test/configurators/index.test.ts` exercising the contract directly (input → output, error cases, idempotency).
2. If the helper produces map entries, nothing extra is needed for init/update parity — the oracle in `platforms.test.ts` already covers every platform in both directions. Add a regression test only for behavior the oracle cannot see, e.g. content that is correct on both paths but wrong.
3. If the helper introduces a new placeholder, extend `resolvePlaceholders` and `resolvePlaceholdersNeutral` together; the test suite for `test/configurators/index.test.ts` includes "neutral renderer parity" cases that catch single-renderer additions.
4. If the helper changes the rendered output of an existing template, run `pnpm test` and visually confirm the diff in the platform integration tests; failure usually points at a missing transform on one side of the init/update pair.

When removing a helper:

- Delete uses in every configurator first (`grep -r "helperName" packages/cli/src/configurators/`), then remove from `shared.ts`. Removing from `shared.ts` first leaves stale call sites that compile if the import survives — TypeScript only catches the bare reference, not a removed export with the same name accidentally re-introduced later.
- Run `pnpm typecheck` after removal, then `pnpm test` — type errors usually appear before test failures here because every configurator imports `shared.ts` directly.
