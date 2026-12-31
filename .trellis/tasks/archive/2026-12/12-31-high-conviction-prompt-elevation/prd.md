# High-Conviction & Craft Prompt Elevation (Layers A/B/C)

## Goal & User Value

Elevate Trellis's planning, implementation, verification, debugging, and domain-audit quality by integrating all 9 prompts from `https://linux.do/t/topic/3454118` plus the verbatim High-Conviction prompt (`do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?`) across three clean architectural layers:

- **Layer A**: Core lifecycle micro-gates inside phase-scoped workflow skills and all 19 `trellis-implement` / 19 `trellis-check` agent templates.
- **Layer B**: Conditional domain review and UI subtraction packs inside global companion skills (`frontend-design`, `code-review-expert`).
- **Layer C**: An on-demand bundled campaign skill (`trellis-elevate`) auto-dispatched to all 21 platforms that converts whole-repo audits into `trellis-decompose` parent/child DAGs.

Value: counters sycophancy, silent sub-agent improvisation, tweak spirals, implicit state machines, and rosy "all green" completion reports without bloating per-turn `<workflow-state>` breadcrumbs or weakening routine task scope discipline.

## Confirmed Facts & Repository Evidence

- **Workflow breadcrumb source**: `packages/cli/src/templates/trellis/workflow.md` is mirrored byte-for-byte to `.trellis/workflow.md` and `marketplace/workflows/native/workflow.md` (`packages/cli/test/contracts/spec-invariants.test.ts:75-90`). Keeping long prompts out of `[workflow-state:*]` preserves the `<200K` smart zone and prevents high-stakes prompt desensitization.
- **Common workflow skills & Copilot prompt mirrors**: `packages/cli/src/templates/common/skills/{brainstorm,before-dev,check,break-loop}.md` are single-source workflow skills. `packages/cli/test/workflow-cli-validate.test.ts:878-895` enforces exact body parity (after stripping frontmatter) between `common/skills/{brainstorm,check}.md` and `copilot/prompts/{brainstorm,check}.prompt.md` (`before-dev.prompt.md` and `break-loop.prompt.md` also mirror their `common/skills/` counterparts).
- **19 + 19 sub-agent templates**: `CHECK_TEMPLATE_REL_PATHS` (`packages/cli/test/workflow-cli-validate.test.ts:904-924`) enumerates all **19** `trellis-check` templates (`16` `.md` platforms incl. `droid/droids/trellis-check.md`, `codex/agents/trellis-check.toml`, `kiro/agents/trellis-check.json`, and `trellis/agents/check.md`). An identical **19** `trellis-implement` templates exist (`16` `.md`, `codex/agents/trellis-implement.toml`, `kiro/agents/trellis-implement.json`, and `trellis/agents/implement.md`). Dogfood copies in `.agents/agents/`, `.claude/agents/`, `.cursor/agents/`, `.codex/agents/`, `.pi/agents/`, and `.trellis/agents/` match their corresponding templates byte-for-byte.
- **Bundled multi-file skill dispatch**: Directories under `packages/cli/src/templates/common/bundled-skills/<name>/` auto-dispatch to all 21 platforms via `getBundledSkillTemplates()` (`packages/cli/src/templates/common/index.ts:127-134`), rendered neutrally via `resolveBundledSkills()`. `BUNDLED_SKILL_NAMES` in `packages/cli/test/configurators/platforms.test.ts:50-56` asserts the exact bundled skill roster.
- **Global companion skills**: `~/.gemini/config/skills/{frontend-design,code-review-expert}` and `~/.agents/skills/{frontend-design,code-review-expert}` both symlink to `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/{frontend-design,code-review-expert}` (canonical non-git directory). Existing skills there (`interrogate`, `improve-codebase-architecture`, `in-your-own-words`) cover post-diff adversarial repros and HTML architecture reports, leaving open-ended multi-campaign audit-to-DAG generation (`trellis-elevate`) uncovered.

## Requirements

### R1 — Layer A Phase 1 Brainstorm Gates (`#7`, `#6`, `#3`, Verbatim High-Conviction)

Update `packages/cli/src/templates/common/skills/brainstorm.md` and `packages/cli/src/templates/copilot/prompts/brainstorm.prompt.md` (exact body parity):

- **Turn-1 Goal & Problem Restatement (`#7`)**: Open the initial planning response with a 2–3 sentence restatement in the AI's own words of the user's underlying goals and problem being solved, separating desired outcome from proposed mechanism to catch XY problems before frontier questions.
- **Depth Elevation Lens — Deeper, Not Bigger (`#6`)**: For complex or architectural tasks, verify (1) **Rawest Material** (start from raw protocol, schema, log, or golden truth rather than digested wrappers), (2) **Specialist Mechanism** (what deeper domain approach eliminates entire edge-case classes within the same scope), and (3) **Independent External Oracle** (what objective check outside human/AI opinion proves correctness, encoded directly into `prd.md` AC and `implement.md`).
- **Implicit State Machine & UX/DX/AX Gate (`#3`)**: Inside `design.md` Deep Module & Seam Gate, require explicit state machines (states, events, legal transitions, illegal states unrepresentable) whenever `>= 2` coupled booleans or async lifecycle phases exist, and evaluate `Sketch-2 Interface Comparison` across **UX / DX / AX**.
- **High-Conviction Gate (Verbatim, One-Way-Door Only)**: Trigger ONLY on irreversible one-way-door decisions (public contracts, state machines, schemas/migrations, root forks, `design.md` Sketch-2). Run self-audit with exact verbatim wording: `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?` Paired with **Anti-Bluff Downgrade Rule**: if NO, never bluff certainty — inspect missing evidence immediately or tag `[Low Conviction — Needs Spike / User Call: <weak link>]`. Reversible engineering defaults stay silent in `Default Assumptions`.
- **In-Place Compression**: Merge `#6` (`Deeper, not bigger`: rawest material, deeper specialist mechanism, independent external oracle) into existing `First Principles Analysis` bullets; keep `#7` restatement to 1–2 opening sentences in Turn 1 (never a separate turn); keep `brainstorm.md` net growth `<= 10` lines.
- **Scenario Routing**: Add a soft-routing bullet for `trellis-elevate` under `## Optional Scenario Skill Routing`.

### R2 — Layer A Phase 2.1 Implement Micro-Decisions, Blind-Spot Honesty & Anti-Tweak-Spiral (`#2`, `#8`)

Update all 19 `trellis-implement` templates plus `packages/cli/src/templates/common/skills/before-dev.md` and `packages/cli/src/templates/copilot/prompts/before-dev.prompt.md`:

- **Anti-Tweak-Spiral (`#8`)**: If 2–3 incremental local patches still leave edge-case cracks or awkward control flow, stop layering tweaks — re-examine the owning **Module**'s state/interface shape or escalate to the main session if outside agreed scope.
- **Unspecified Taste Decisions (omit if none)**: When artifacts left genuine behavior/contract ambiguity, output `### Unspecified Taste Decisions (omit if none)` (`<file>:<line> - Chosen: <decision> | Considered: <alternatives> | Why: <rationale>`). Omit the entire heading when artifacts fully specified the change; never list naming or formatting trivia.
- **Open Risks & Unverified Surfaces (`#8`)**: Merge disclosure into the existing Open Risks section (`### Open Risks & Unverified Surfaces`, or `### Open Questions, Risks & Unverified Surfaces` in `trellis/agents/implement.md`; summary bullet in `codex/agents/trellis-implement.toml`) — zero extra mandatory sections.

### R3 — Layer A Phase 2.2 Check Implicit State-Machine Smell, High-Conviction Sign-Off & Blind-Spot Disclosure (`#2`, `#3`, `#8`, Verbatim High-Conviction)

Update all 19 `trellis-check` templates plus `packages/cli/src/templates/common/skills/check.md` and `packages/cli/src/templates/copilot/prompts/check.prompt.md`:

- Audit any `Unspecified Taste Decisions` reported by Phase 2.1 against `prd.md`, `design.md`, and `.trellis/spec/` under Axis 1.
- Expand Axis 2 Check #3 (`Interface & State Pollution`) to explicitly flag **implicit state machines** (coupled boolean flags or scattered lifecycle mutations across callers).
- Add **High-Conviction Sign-Off Gate (`Pass: final` / `Deep audit: required` / `[finish]` only; skip on `mid-iteration`)** using exact verbatim wording `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?` — prohibiting rubber-stamping unverified assumptions.
- Add `- Unverified / Mocked Surfaces: <one-line disclosure or "None">` directly inside `### Verification Results` (`## Verification` in `codex/agents/trellis-check.toml`) — **zero new `###` headings**.

### R4 — Layer A Phase 3.2 Break-Loop Invariant & Property-Test Prevention (`#1` bullets 3 & 4)

Update `packages/cli/src/templates/common/skills/break-loop.md` and `packages/cli/src/templates/copilot/prompts/break-loop.prompt.md` (exact body parity):

- In `4-Tier Structural Prevention Funnel` Tier 3 (`Seam Regression & Property/Invariant Test`), require extracting broken **implicit invariants**, searching for counterexamples, and preferring **property-based or exhaustive transition-table tests** over single-point regressions for parser, state-machine, lock, serialization, and lifecycle bugs.

### R5 — Layer C Bundled `trellis-elevate` Skill (`#1` all 4 bullets, `#3` full-app audit, `#6`, Verbatim High-Conviction)

Create `packages/cli/src/templates/common/bundled-skills/trellis-elevate/SKILL.md` and `packages/cli/src/templates/common/bundled-skills/trellis-elevate/references/elevation-lenses.md`:

- 4 on-demand codebase audit & campaign-generation lenses:
  1. **Implicit State Machine & UX/DX/AX Elevation**
  2. **100x Performance & Bottleneck Elevation**
  3. **Via Negativa Simplification ("Delete Half Without Breaking")**
  4. **Implicit Invariants, Counterexamples & Property-Test Hardening**
- Enforce read-only raw-material audit persisted to `{TASK_DIR}/research/<lens>-audit.md` (`file:line` evidence, independent external verification oracle, non-breaking constraint, and verbatim High-Conviction filter) handing off cleanly into a `trellis-decompose` parent/child campaign tree.
- Register/document in:
  - `packages/cli/src/templates/common/bundled-skills/trellis-meta/SKILL.md`
  - `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/local-architecture/bundled-skills.md`
  - `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/customize-local/change-skills-or-commands.md`
  - `packages/cli/src/templates/dsh/DSH.md`
  - `.trellis/spec/cli/backend/platform-integration.md` (bundled skill roster sync during Phase 3.3)
  - Leave `packages/cli/src/templates/trellis/workflow.md`, `.trellis/workflow.md`, and `marketplace/workflows/native/workflow.md` **100% untouched** (`trellis-elevate` auto-dispatches via `bundled-skills/` and soft-routes from `brainstorm.md`).

### R6 — Layer B Companion Skills (`#4`, `#9`, `#5`, `#8` visual critique)

Update canonical files under `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/`:

- `frontend-design/SKILL.md` + new `frontend-design/references/ui-slop-audit.md`: compact **Subtraction & Anti-UI-Slop Principles** anchored by `"Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining."` (`#9`), visual render-zoom-compare critique loop (`#8`), and lazy-loaded full 8-step UI Slop Audit reference (`#4`).
- `code-review-expert/references/core/security-checklist.md`: ensure all 14 vulnerabilities from `#5` are explicitly covered, adding a `## Business Logic, Abuse & AI Prompt Trust` section (client-side price/amount trust, negative/zero/NaN quantities, coupon/idempotency replay, signup/profile role escalation, unverified payment webhooks, login/OTP rate limits, prompt injection, unsafe file uploads, exposed `.env`/`.git`/admin routes).
- `code-review-expert/references/custom/frontend-web.md` (+ `INDEX.md` trigger tokens if needed): add diff-verifiable UI slop & state-flicker rules (`[P2]` empty-state-while-loading race, hover/active `font-weight` layout shift, cards-in-cards nested chrome, generic `"Submit"` button copy, decorative `IconSparkles` / redundant sublabels).

### R7 — Dogfood Mirror Sync & Executable Contract Tests

- Sync all existing repo dogfood mirrors in `/Users/superjinge/Documents/doc/Github/Trellis` (`.trellis/workflow.md`, `.trellis/agents/{implement,check}.md`, `.agents/agents/*`, `.claude/agents/*`, `.cursor/agents/*`, `.codex/agents/*`, `.pi/agents/*`, and existing skill roots under `.agents/skills/`, `.claude/skills/`, `.cursor/skills/`) without creating unwanted platform directories.
- Add/update contract tests in `packages/cli/test/configurators/platforms.test.ts` and `packages/cli/test/workflow-cli-validate.test.ts`.

## Acceptance Criteria

- **AC-1**: `common/skills/{brainstorm,before-dev,check}.md` match `copilot/prompts/{brainstorm,before-dev,check}.prompt.md` body-for-body (verified by Vitest parity test); `break-loop.prompt.md` contains `implicit invariant` and `property-based`; `brainstorm` and `check` contain the verbatim string `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?` (scoped to one-way doors / `Pass: final`); `brainstorm.md` net growth `<= 10` lines.
- **AC-2**: All 19 `trellis-implement` templates contain `Unspecified Taste Decisions`, `Unverified`, and `Anti-Tweak-Spiral`; all 19 `trellis-check` templates contain the verbatim High-Conviction question, implicit state-machine check, and `Unverified / Mocked Surfaces` inside existing `Verification` section with zero new `###` headings (verified by Vitest matrix test across all 19 + 19 paths, including valid TOML/JSON parsing for `codex` and `kiro`).
- **AC-3**: `trellis-elevate` ships via `getBundledSkillTemplates()` to all 21 platforms (`BUNDLED_SKILL_NAMES` in `platforms.test.ts` passes; `pnpm build` and `npm --prefix packages/cli pack --dry-run --json` include `dist/templates/common/bundled-skills/trellis-elevate/{SKILL.md,references/elevation-lenses.md}`; neutral `{{PYTHON_CMD}}` placeholders keep `.agents/skills/trellis-elevate/` byte-identical across Codex/Gemini/Pi/Kimi/DSH).
- **AC-4**: All repo dogfood mirrors match CLI templates with zero drift (`spec-invariants.test.ts` passes; `python3 ./.trellis/scripts/task.py workflow-check` and `python3 ./.trellis/scripts/task.py spec-check --drift` exit 0 with 0 hard errors and 0 new `[WARN]`).
- **AC-5**: `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/frontend-design/{SKILL.md,references/ui-slop-audit.md}` and `code-review-expert/references/{core/security-checklist.md,custom/frontend-web.md,custom/INDEX.md}` contain all `#4`/`#5`/`#8`/`#9` rules cleanly and resolve identically via `~/.gemini/config/skills/` and `~/.agents/skills/` symlinks.
- **AC-6**: Full verification suite passes: `pnpm build && pnpm lint && pnpm typecheck && pnpm test`.

## Out of Scope

- Modifying `packages/cli/src/templates/trellis/workflow.md`, `.trellis/workflow.md`, or `marketplace/workflows/native/workflow.md` (`0` bytes added to `SessionStart` / `<workflow-state>` breadcrumbs; `marketplace` submodule stays clean).
- Modifying `@mindfoldhq/trellis-core` runtime state machines, golden JSON schemas, or `trellis-hud` Swift code (`WorkflowParser` compatibility remains intact).
- Bumping npm release version or creating git tags (reserved for the release step).
- Modifying unrelated untracked files (`.idea/`).

## Blocking Open Questions

None. Scope (Layers A + B + C) and verbatim English High-Conviction wording were explicitly confirmed by the user.
