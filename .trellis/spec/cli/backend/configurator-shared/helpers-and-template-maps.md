# Configurator Shared Helpers — Roster & Template Maps

## Public Helper Roster (`configurators/shared.ts`)

| Group | Helper | Contract |
|-------|--------|----------|
| Python resolution | `setResolvedPythonCommand` / `resetResolvedPythonCommand` | Called once by `init` after host probe; tests reset in `beforeEach`/`afterEach` to avoid state leaks |
| | `getPythonCommandForPlatform` | Returns resolved cmd or OS default (`python` win32 / `python3` else). Do NOT pass optional `platform` arg in prod (bypasses cache) |
| | `replacePythonCommandLiterals` | Line-wise `python3` → resolved cmd, **skipping `#!` shebangs**; idempotent. Called once per map by `renderTemplateMap` (only call directly when rewriting before another encoding, e.g. `snow.ts:85` JSON wrapping) |
| Substitution | `resolvePlaceholders` | Resolves `{{PYTHON_CMD}}`, `{{CMD_REF:name}}`, `{{EXECUTOR_AI}}`, `{{USER_ACTION_LABEL}}`, `{{CLI_FLAG}}`, `{{#FLAG}}`/`{{^FLAG}}` (`AGENT_CAPABLE`, `HAS_HOOKS`), collapses blank lines. Without `TemplateContext`, resolves `{{PYTHON_CMD}}` only |
| | `resolvePlaceholdersNeutral` | Same set, but renders `{{CMD_REF:name}}` as `` `name` (Trellis command) ``. **Mandatory for `.agents/skills/`** so Codex/Gemini/other writers stay byte-identical |
| Wrapping | `wrapWithSkillFrontmatter` | Prepends YAML frontmatter using `SKILL_DESCRIPTIONS` (bare name, `trellis-` stripped). **Throws if missing** |
| | `wrapWithCommandFrontmatter` | Same using separate `COMMAND_DESCRIPTIONS` (one-line palette imperatives; Qoder) |
| Resolvers | `resolveCommands` | Plain commands (no frontmatter). Filters `start.md` **only when `agentCapable && hasHooks`** (`agentCapable && !hasHooks` platforms like Codex/ZCode/OpenCode/Reasonix keep `start`). Exception: Pi keeps `.pi/prompts/trellis-start.md` via `resolveCommands({ ...ctx, hasHooks: false })` |
| | `resolveSkills` / `resolveSkillsNeutral` | 5 workflow skills (`brainstorm`, `before-dev`, `check`, `break-loop`, `update-spec`) with frontmatter; neutral variant for `.agents/skills/` |
| | `resolveAllAsSkills` / `resolveAllAsSkillsNeutral` | Folds commands into `trellis-*` skills (skill-only platforms; same two-flag `start` filter); neutral variant for `.agents/skills/` (Codex) |
| | `resolveBundledSkills` | Resolves multi-file `templates/common/bundled-skills/` via `resolvePlaceholdersNeutral` (strips `--platform {{CLI_FLAG}}`). Already owns frontmatter — never wrap. Pass as 3rd arg to `collectSkillTemplates` |
| Map builders | `collectSkillTemplates(skillsRoot, skills, bundledSkills?)` | `<skillsRoot>/<name>/SKILL.md` + bundled relative paths |
| | `collectBothTemplates(ctx, cmdPath, skillRoot, wrapCmd?)` | Commands + skills for "both" platforms (`cursor`, `antigravity`, `devin`, `kilo`, `qoder`) |
| | `collectSharedHooks(hooksPath, platform)` | Python hooks from `SHARED_HOOKS_BY_PLATFORM` via `getSharedHookScriptsForPlatform` — never hand-pick. Class-2 platforms absent from `inject-subagent-context.py`; Pi must NOT call |
| | `renderTemplateMap(files)` | Applies `replacePythonCommandLiterals` to every map value (shared by init and update) |
| | `writeTemplateMap(cwd, files)` | Calls `renderTemplateMap`, splits POSIX keys on `/`, creates parent dirs, writes idempotently |
| Pull-based prelude (class-2) | `SubAgentType`, `buildPullBasedPrelude`, `detectSubAgentType` | `"implement" \| "check"` only (`research` excluded → returns `null`). Standard 3-layer discovery: dispatch `Active task:` → `task.py current --source` → ask user |
| | `injectPullBasedPreludeMarkdown` / `Toml`, `applyPullBasedPreludeMarkdown` / `Toml` | Inserts after MD frontmatter or inside Codex `developer_instructions = """` (no-op if regex misses). Apply when populating the map (`gemini`, `qoder`, `trae`, `copilot`, `grok`, `kimi`, `pi`) |
| Copilot | `normalizeCopilotMarkdownAgents` | Rewrites canonical `tools:` names to Copilot vocabulary via `mapLegacyToolToCopilot`; run before `applyPullBasedPreludeMarkdown` |

Never hand-stitch `getCommandTemplates() + resolvePlaceholders + wrapWithSkillFrontmatter` in a configurator; use the high-level resolvers.

---

## Template Maps — Describe Each Platform's File Set Once

Each platform must have exactly **one** description so `trellis init` and `trellis update` cannot drift (0.5.5 Codex drift deleted a skill dir without regenerating it).

### Signatures

```typescript
// configurators/<platform>.ts
export function collect<Platform>Templates(): Map<string, string>;
export function configure<Platform>(cwd: string, options?: PlatformConfigureOptions): Promise<void>; // residuals only

// configurators/index.ts
interface PlatformFunctions {
  configure: (cwd: string, options?: PlatformConfigureOptions) => Promise<void>;
  collectTemplates?: () => Map<string, string>;
}
function fromTemplates(collectTemplates: () => Map<string, string>): PlatformFunctions;
export function configurePlatform(id: AITool, cwd: string, options?: PlatformConfigureOptions): Promise<void>;
export function collectPlatformTemplates(id: AITool): Map<string, string> | undefined;
```

### Contracts

- **Map key**: POSIX relative path from project root incl. config-dir prefix (never absolute, never backslashed; convert `path.join` via `toPosix`). `writeTemplateMap` splits on `/` and `.template-hashes.json` uses the same key.
- **Map value**: final content *before* `python3` → `python` rewrite (`renderTemplateMap` runs it once for both init and update).
- **Purity**: `collectTemplates()` takes no `cwd` (may read only bundled package templates).
- **Derivation**: `fromTemplates(collect…)` derives `configure` (18 of 21 platforms).
- **Permitted residuals** (only work a `Map<path, content>` cannot express — never restate files):
  - `claude-code`: opt-in `--with-statusline` adds `.claude/hooks/statusline.py` and edits `settings.json`.
  - `codex`: `ensureDir(.codex/skills)` (intentionally empty user extension dir). (`preserveCodexAgentModelKeys(cwd, files)` is a shared map transform run after render in both `configureCodex` and `update.ts`.)
  - `zcode`: one-shot stderr notice (no hot-reload for hooks).
- **Nothing else decides installed files**: no second walk, no extra `writeFile` in `configure`, no ad-hoc writes in `commands/init.ts`.

### Parity Oracle & Exemptions (`test/configurators/platforms.test.ts`)

Enforced automatically across all `PLATFORM_IDS`:
- `configure` writes no path absent from `collectTemplates` (except `CONFIGURE_ONLY_PATHS`).
- `collectTemplates` holds no path `configure` omits; byte-identical under default AND `setResolvedPythonCommand("python")`.
- No unexpected empty dirs (except `CONFIGURE_ONLY_EMPTY_DIRS`).
- Running `configure` twice is idempotent.
- `test/templates/shared-hooks.test.ts`: every entry in `SHARED_HOOKS_BY_PLATFORM` is actually wired in the platform config.
- Omitting `collectTemplates` in registry silently hides the platform from `update` and `getConfiguredPlatforms`.

Exemptions (must stay commented with reason & consequence):
- `CONFIGURE_ONLY_PATHS = { ".claude/hooks/statusline.py" }` — opt-in only. **Known consequence**: `pruneOrphanManifestKeys` drops its hash, freezing it after first `update` and leaving it behind on `uninstall`.
- `CONFIGURE_ONLY_EMPTY_DIRS = { codex: [".codex/skills"] }`.

### Wrong vs Correct & Tests

- **Wrong**: exporting both `configureFoo` (writing files directly) and `collectFooTemplates` (forgetting one file leaves it untracked forever).
- **Correct**: export `collectFooTemplates()` and register `foo: fromTemplates(collectFooTemplates)` (if a residual is needed, call `writeTemplateMap(cwd, collectFooTemplates())` first, then run the residual).
- **Tests**: don't duplicate the 4 registry-wide parity assertions per platform; add content assertions in `test/templates/<platform>.test.ts` (against resolver output) and direct residual-effect tests when a residual exists.
