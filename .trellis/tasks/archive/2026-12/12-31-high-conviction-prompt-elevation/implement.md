# Implementation Plan: High-Conviction & Craft Prompt Elevation

## Pre-Start Checks

- Confirm `prd.md`, `design.md`, and `implement.md` are reviewed and approved by the user in a subsequent message.
- Run `python3 ./.trellis/scripts/task.py start 12-31-high-conviction-prompt-elevation` in the **main session only** after approval.
- Confirm both `implement.jsonl` and `check.jsonl` contain 6 curated spec entries (`task.py validate` passes).

## Ordered Execution Checklist

### Step 1 — Layer A Common Workflow Skills & Copilot Prompt Mirrors (8 files)

Keep exact body parity (after stripping YAML frontmatter) between each `common/skills/<name>.md` and `copilot/prompts/<name>.prompt.md`:

- `packages/cli/src/templates/common/skills/brainstorm.md` & `packages/cli/src/templates/copilot/prompts/brainstorm.prompt.md`
  - Merge `#6` (`Deeper, not bigger`) into `First Principles Analysis` bullets in place; add concise `#7` Turn-1 restatement + One-Way-Door High-Conviction Gate (`do you have high conviction...` + Anti-Bluff Downgrade Rule, exempting reversible `Default Assumptions`); add Implicit State Machine & UX/DX/AX check to `design.md` rules; add `trellis-elevate` soft-routing bullet. Keep `brainstorm.md` net growth `<= 10` lines.
- `packages/cli/src/templates/common/skills/before-dev.md` & `packages/cli/src/templates/copilot/prompts/before-dev.prompt.md`
  - Add 3 compact bullets: Anti-Tweak-Spiral (`#8`), `Unspecified Taste Decisions (omit if none)` (`#2`), and `Unverified Surfaces` (`#8`).
- `packages/cli/src/templates/common/skills/check.md` & `packages/cli/src/templates/copilot/prompts/check.prompt.md`
  - Audit Phase 2.1 `Unspecified Taste Decisions` in Axis 1; expand Axis 2 Check #3 to flag implicit state machines; add verbatim High-Conviction Sign-Off Gate (`Pass: final` / `Deep audit: required` / `[finish]` only; skip on `mid-iteration`).
- `packages/cli/src/templates/common/skills/break-loop.md` & `packages/cli/src/templates/copilot/prompts/break-loop.prompt.md`
  - Expand Tier 3 (`Seam Regression & Property/Invariant Test`) to extract broken implicit invariants, search counterexamples, and prefer property-based or exhaustive state-transition tests for parser/state-machine/lock/serialization/lifecycle bugs.

### Step 2 — Layer A 19 `trellis-implement` + 19 `trellis-check` Agent Templates (38 files)

Apply the identical contract deltas cleanly (using a small scripted/audited pass or grouped edits, preserving each file's unique context-loading/tool frontmatter):

- **19 `trellis-implement` templates** (Anti-Tweak-Spiral + optional `### Unspecified Taste Decisions (omit if none)` + upgrade `Open Risks` -> `Open Risks & Unverified Surfaces`):
  - `antigravity/agents/trellis-implement.md`
  - `claude/agents/trellis-implement.md`
  - `codebuddy/agents/trellis-implement.md`
  - `codex/agents/trellis-implement.toml` (valid TOML multiline string; folded into `Targeted Fast Verification & Report`)
  - `cursor/agents/trellis-implement.md`
  - `droid/droids/trellis-implement.md`
  - `gemini/agents/trellis-implement.md`
  - `grok/agents/trellis-implement.md`
  - `kimi/agents/trellis-implement.md`
  - `kiro/agents/trellis-implement.json` (valid JSON-escaped `"prompt"`)
  - `omp/agents/trellis-implement.md`
  - `opencode/agents/trellis-implement.md`
  - `pi/agents/trellis-implement.md`
  - `qoder/agents/trellis-implement.md`
  - `reasonix/agents/trellis-implement.md`
  - `snow/agents/trellis-implement.md`
  - `trae/agents/trellis-implement.md`
  - `zcode/agents/trellis-implement.md`
  - `trellis/agents/implement.md` (`### Open Questions, Risks & Unverified Surfaces`)
- **19 `trellis-check` templates** (`CHECK_TEMPLATE_REL_PATHS` — Axis 1 taste-decision check + Axis 2 implicit state-machine smell + verbatim High-Conviction Sign-Off Gate on `Pass: final`/`Deep audit: required`/`[finish]` + `- Unverified / Mocked Surfaces:` inside existing `### Verification Results` / `## Verification`):
  - Same 16 `.md` platforms (`trellis-check.md`), `codex/agents/trellis-check.toml`, `kiro/agents/trellis-check.json`, and `trellis/agents/check.md`.

### Step 3 — Layer C Bundled `trellis-elevate` Skill, `workflow.md`, `trellis-meta` & `DSH.md` (8+ files)

- Create `packages/cli/src/templates/common/bundled-skills/trellis-elevate/SKILL.md` (YAML frontmatter `name: trellis-elevate`, neutral `{{PYTHON_CMD}}` only, read-only raw-material audit -> `{TASK_DIR}/research/<lens>-audit.md` -> verbatim High-Conviction filter -> handoff to `trellis-decompose`).
- Create `packages/cli/src/templates/common/bundled-skills/trellis-elevate/references/elevation-lenses.md` (detailed 4 lenses: Implicit State Machine & UX/DX/AX, 100x Performance, Via Negativa Simplification, Implicit Invariants & Property-Test Hardening).
- Update `packages/cli/src/templates/common/bundled-skills/trellis-meta/SKILL.md`, `references/local-architecture/bundled-skills.md`, and `references/customize-local/change-skills-or-commands.md` (`"five"` -> `"six"`) to list `trellis-elevate`.
- Update `packages/cli/src/templates/dsh/DSH.md` bundled skills list to include `trellis-elevate`.
- Leave `packages/cli/src/templates/trellis/workflow.md`, `.trellis/workflow.md`, and `marketplace/workflows/native/workflow.md` **100% untouched**.

### Step 4 — Build CLI & Sync Existing Repo Dogfood Mirrors

- Run `pnpm build`.
- Inspect existing dogfood directories in repo root (`.trellis/workflow.md`, `.trellis/agents/{implement,check}.md`, `.agents/agents/*`, `.claude/agents/*`, `.cursor/agents/*`, `.codex/agents/*`, `.pi/agents/*`, `.agents/skills/*`, `.claude/skills/*`, `.cursor/skills/*`, and `.omp` / `.opencode` / `.agent` only if they actually contain matching managed files) and sync ONLY existing dogfood mirrors — never create unused platform roots.
- Note: `.trellis/spec/cli/backend/platform-integration.md` bundled-skill list update is routed through Phase 3.3 (`trellis-update-spec`) or confirmed in the same task commit batch per repo policy (`trellis-check` reports spec candidates; main session applies them).

### Step 5 — Layer B Global Companion Skills (`com.ai-toolbox/skills/`, 5 files)

- `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/frontend-design/SKILL.md`
  - Add compact Subtraction & Anti-UI-Slop Principles anchored by `"Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining."` (`#9`), visual render-zoom-compare critique loop (`#8`), and pointer to `references/ui-slop-audit.md`.
- `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/frontend-design/references/ui-slop-audit.md` (new file)
  - Full 8-step UI Slop Audit checklist from `#4` with preserved rules and final 5-second/next-action/removal gate.
- `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/code-review-expert/references/core/security-checklist.md`
  - Ensure all 14 vulnerabilities from `#5` are explicitly covered; add `## Business Logic, Abuse & AI Prompt Trust` section.
- `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/code-review-expert/references/custom/frontend-web.md` (+ `INDEX.md` diff triggers if needed)
  - Add concise `[P2]` diff-verifiable UI slop / state-flicker rules (`empty-state-while-loading`, hover/active `font-weight` CLS shift, nested cards-in-cards chrome, generic `"Submit"` copy, decorative `IconSparkles` / redundant sublabels) while keeping file strictly repo-agnostic.

### Step 6 — Executable Contract Tests & Full Verification

- `packages/cli/test/configurators/platforms.test.ts`:
  - Add `"trellis-elevate"` to `BUNDLED_SKILL_NAMES` and assert `trellis-elevate/references/elevation-lenses.md` ships across platforms.
- `packages/cli/test/workflow-cli-validate.test.ts`:
  - Extend Copilot prompt body-parity loop to `["brainstorm", "before-dev", "check"]` and assert `break-loop.prompt.md` contains `implicit invariant` and `property-based`.
  - Add `IMPLEMENT_TEMPLATE_REL_PATHS` (all 19) marker check for `Anti-Tweak-Spiral`, `Unspecified Taste Decisions`, and `Unverified` (plus JSON parse for `kiro` and TOML syntax check for `codex`).
  - Extend `CHECK_TEMPLATE_REL_PATHS` `REQUIRED_CHECK_AUDIT_MARKERS` for verbatim High-Conviction question, implicit state-machine smell, and `Unverified / Mocked Surfaces`.
  - Add `trellis-elevate` bundled-skill contract test asserting YAML frontmatter, neutral `{{PYTHON_CMD}}`, 4 elevation lenses, `trellis-decompose` handoff, and verbatim High-Conviction filter.

## Validation Commands

```bash
# 1. Workflow & spec checks (inspect stdout for [WARN])
python3 ./.trellis/scripts/task.py workflow-check
python3 ./.trellis/scripts/task.py spec-check --drift

# 2. Build, lint, typecheck, and full test suite
pnpm build && pnpm lint && pnpm typecheck && pnpm test

# 3. Verify npm pack includes dist/templates/common/bundled-skills/trellis-elevate/
npm --prefix packages/cli pack --dry-run --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const files=d[0].files.map(f=>f.path); console.log(files.filter(p=>p.includes('trellis-elevate'))); if(!files.some(p=>p.endsWith('trellis-elevate/SKILL.md'))||!files.some(p=>p.endsWith('trellis-elevate/references/elevation-lenses.md'))) process.exit(1);"

# 4. Verify external companion skill symlinks & contents
ls -la ~/.gemini/config/skills/frontend-design/references/ui-slop-audit.md ~/.agents/skills/frontend-design/references/ui-slop-audit.md
```

## Risky Files & Rollback Points

- `packages/cli/src/templates/codex/agents/trellis-{implement,check}.toml` — unescaped `"""` breaks TOML parsing; verify with Python `tomllib` / Node check.
- `packages/cli/src/templates/kiro/agents/trellis-{implement,check}.json` — unescaped quotes/newlines break `JSON.parse`; verify explicitly in test.
- `packages/cli/src/templates/trellis/workflow.md` — touching `[workflow-state:*]` tags risks breaking `workflow-check` and `trellis-hud` `WorkflowParser`; restrict edits to the two `Active Task Routing` lines.
- `packages/cli/src/templates/copilot/prompts/*.prompt.md` — must stay body-identical to `common/skills/*.md`.
- Rollback: revert the single task commit in git, and revert the isolated edits/new file in `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/` if needed.
