# Technical Design: High-Conviction & Craft Prompt Elevation

## Architecture Overview & 3-Layer Seam Placement

The 10 prompts (9 from `linux.do/t/topic/3454118` + verbatim High-Conviction prompt) are partitioned across 3 existing **Seams** so each **Module** maximizes **Depth** (high behavioral **Leverage** behind a small per-phase **Interface**) and **Locality** (zero cross-domain token leakage):

| Layer | Owning **Seam** | Concrete **Adapters** | Prompts Mapped | Context Cost Profile |
| --- | --- | --- | --- | --- |
| **Layer A** | Lifecycle Phase Template **Seam** (`common/skills/*`, `*/agents/trellis-{implement,check}.*`, `trellis/agents/{implement,check}.md`) | `brainstorm`, `before-dev`, `check`, `break-loop`, 4 Copilot prompt mirrors, 19 `implement` + 19 `check` agent templates | `#7`, `#6`, `#3` (incremental), `#2`, `#8` (anti-tweak-spiral + blind-spot honesty), `#1` (bullets 3–4), verbatim High-Conviction | Fires strictly inside its owning phase; 0 bytes added to per-turn `<workflow-state>` breadcrumbs |
| **Layer B** | Conditional Companion Skill **Seam** (`com.ai-toolbox/skills/`) | `frontend-design` (Phase 2 Scenario Skill) and `code-review-expert` (Layer 1 `core/security-checklist.md` + Layer 2 `custom/frontend-web.md`) | `#4` (full 8-step UI slop ref), `#9` (subtraction anchor), `#5` (14 business-logic/web vulns), `#8` (visual render-zoom critique) | Backend/CLI diffs pay 0 bytes for UI rules; `Deep Stack Audit` loads security/UI packs automatically |
| **Layer C** | Bundled Multi-File Skill Auto-Dispatch **Seam** (`getBundledSkillTemplates()` -> `resolveBundledSkills()` -> `collectSkillTemplates()`) | `packages/cli/src/templates/common/bundled-skills/trellis-elevate/` (`SKILL.md` + lazy `references/elevation-lenses.md`) | `#1` (all 4 bullets), `#3` (full-app audit), `#6` (rawest material + external oracle), verbatim High-Conviction | Auto-dispatched to all 21 platform **Adapters** with zero configurator code changes; lazy-loaded only on campaign requests |

## Sketch-2 Interface Comparison (UX / DX / AX)

### Candidate A — Global Breadcrumb & Monolithic Prompt Injection (Rejected)

Inject High-Conviction, 100x, state-machine, UI-slop, and 14-vulnerability checklists directly into `workflow.md` `[workflow-state:planning]` / `[workflow-state:in_progress]` blocks and flatten all references into `SKILL.md` bodies.

- **UX**: Trivial edits trigger hyperbolic risk warnings every turn ("boy who cried wolf"), causing models to perform performative bravado instead of honest uncertainty tagging.
- **DX**: Poor **Locality** — updating a UI or security rule forces editing core Trellis workflow templates and churning `.template-hashes.json` across every project.
- **AX**: Violates `<200K` Smart Zone discipline by injecting 1,200+ irrelevant words into pure CLI/backend sub-agent prompts.

### Candidate B — Phase-Scoped Micro-Gates + Lazy Reference Seams + Bundled `trellis-elevate` Module (Chosen)

- Place the verbatim High-Conviction prompt strictly at the **2 irreversible commitment gates** (`trellis-brainstorm` one-way-door recommendations/final-review gate and `trellis-check` `Pass: final` / `Deep audit: required` / `[finish]` sign-off gate), paired with an explicit **Anti-Bluff Downgrade Contract** (`[Low Conviction — Needs Spike / User Call: <weak link>]`). Reversible defaults stay silent in `Default Assumptions` and `mid-iteration` checks skip the gate.
- Extend the sub-agent `Report Format` **Interface** with zero extra mandatory headings: merge unverified surfaces into `Open Risks & Unverified Surfaces` (implement) and one line under `Verification Results` (check), and make `Unspecified Taste Decisions (omit if none)` omitted when artifacts fully specify the change.
- Route whole-repo campaign prompts (`#1`, `#3` full-app) behind `trellis-elevate` (`SKILL.md` + lazy `references/elevation-lenses.md`), feeding `trellis-decompose`.
- **UX**: Surfaces honest blind spots and silent design micro-decisions without noisy per-turn theatrics.
- **DX**: Single source of truth per layer (`common/skills/*` mirrored to Copilot; `bundled-skills/trellis-elevate/` auto-dispatched to 21 platforms; `com.ai-toolbox/skills/` symlinked globally), locked by Vitest parity tests.
- **AX**: Every sub-agent prompt stays sharp, domain-clean, and comfortably beneath `context_injection` byte caps (`max_file_bytes: 32768`, `max_total_bytes: 131072`).

## Deletion Test & Seam Discipline

- **Deletion Test — `trellis-elevate`**: Deleting it forces users to re-paste `#1`/`#3` prompts by hand and reconstruct the `read-only raw-material audit -> external golden oracle -> trellis-decompose parent/child tree` pattern on every elevation campaign (as previously done manually for `12-31-state-machine-elevation`). It earns its keep.
- **Deletion Test — Report Format fields**: Deleting `Unspecified Taste & Design Decisions` or `Residual Weaknesses & Unverified Surfaces` hides silent sub-agent assumptions and unverified mock paths inside raw diffs across all 19 platforms. Both fields earn their keep.
- **Two-Adapter Rule**: Zero new TypeScript or Python runtime wrapper classes are introduced. Layer C reuses the existing `getBundledSkillTemplates()` **Seam** spanning 21 concrete platform configurator **Adapters**.

## Cross-Platform Contracts & Invariants

1. **Neutral Placeholder Invariant (`trellis-elevate`)**: Use `{{PYTHON_CMD}}` only (no platform-specific slash prefixes or `--platform` flags) so `resolveBundledSkills()` produces byte-identical files under `.agents/skills/trellis-elevate/` across Codex, Gemini CLI, Pi, Kimi Code, and DSH.
2. **Copilot Body-Parity Invariant**: `copilot/prompts/{brainstorm,before-dev,check}.prompt.md` bodies (after stripping YAML frontmatter) must match `common/skills/{brainstorm,before-dev,check}.md` verbatim (`break-loop.prompt.md` preserves its native `/update-spec` command reference while carrying the same Tier 3 invariant/property-test rule).
3. **19 + 19 Agent Template Format Invariants**:
   - **Markdown agents** (16 platforms + `trellis/agents/{implement,check}.md`): `implement` uses `### Unspecified Taste Decisions (omit if none)` and `### Open Risks & Unverified Surfaces` (`### Open Questions, Risks & Unverified Surfaces` in `trellis/agents/implement.md`); `check` adds `- Unverified / Mocked Surfaces:` directly under `### Verification Results` (zero new `###` headings).
   - **`codex/agents/trellis-{implement,check}.toml`**: keep valid TOML multiline `"""..."""` syntax; in `trellis-implement.toml`, fold both items into `Targeted Fast Verification & Report`; in `trellis-check.toml`, add `- Unverified / Mocked Surfaces:` directly under `## Verification`.
   - **`kiro/agents/trellis-{implement,check}.json`**: keep valid JSON-escaped `"prompt"` strings (`JSON.parse` must succeed).
   - **Verbatim marker**: Both `brainstorm` and all 19 `trellis-check` templates (+ `common/skills/check.md`) must contain the exact substring `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?`.
4. **Workflow Parser Invariant**: Leave `workflow.md` and `marketplace/workflows/native/workflow.md` 100% untouched (`trellis-elevate` routes from `brainstorm.md` and auto-dispatches via `bundled-skills/`), guaranteeing zero impact on `SessionStart`, `task.py workflow-check`, and `trellis-hud`'s `WorkflowParser`.
5. **Runtime Hook Safety**: No changes are made to `inject-subagent-context.py`, OpenCode JS, Pi TS, OMP TS, or `antigravity.py` because none of them rewrite `Report Format` headings, keeping `context_injection` byte limits and 3-way frozen notices untouched.
6. **External Companion Skill Invariant**: `/Users/superjinge/Library/Application Support/com.ai-toolbox/skills/code-review-expert/references/custom/frontend-web.md` stays strictly repo-agnostic (passing the `INDEX.md` Litmus Test) and keeps concise `[P0]`–`[P2]` rules with Bad/Good snippets.

## Exact Text Additions (Interface Contracts)

- **High-Conviction Verbatim Gate**:
  `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?`
  Paired downgrade output: `[Low Conviction — Needs Spike / User Call: <weak link>]`.
- **Implement Report Additions**:
  - `### Unspecified Taste Decisions (omit if none)` (`<file>:<line> - Chosen: <decision> | Considered: <alternatives> | Why: <rationale>`; omit entire heading if none)
  - `### Open Risks & Unverified Surfaces` (`### Open Questions, Risks & Unverified Surfaces` in `trellis/agents/implement.md`; summary bullet in `codex/agents/trellis-implement.toml`)
- **Check Report Additions**:
  - `- Unverified / Mocked Surfaces: <one-line disclosure or "None">` directly inside `### Verification Results` (`## Verification` in `codex/agents/trellis-check.toml`) — zero new headings
  - Axis 1 check on reported `Unspecified Taste Decisions`
  - Axis 2 Check #3 expansion covering implicit state machines (coupled boolean flags / scattered lifecycle mutations)
  - High-Conviction Sign-Off Gate (`Pass: final` / `Deep audit: required` / `[finish]` only; skip on `mid-iteration`)

## Compatibility, Risks & Rollback

- **Risk 1 — JSON/TOML escaping errors in `kiro` / `codex` agent templates**: Mitigated by parsing every JSON/TOML template in Vitest/Python checks during Phase 2.
- **Risk 2 — Dogfood mirror drift (`spec-invariants.test.ts`)**: Mitigated by updating `.trellis/workflow.md`, `marketplace/workflows/native/workflow.md`, `.trellis/agents/{implement,check}.md`, `.agents/agents/*`, `.claude/agents/*`, `.cursor/agents/*`, `.codex/agents/*`, `.pi/agents/*`, and existing dogfood skill directories in sync, verified via `spec-invariants.test.ts`.
- **Risk 3 — `trellis-meta` or `workflow.md` regression tests**: Mitigated by running full `pnpm test` and `task.py workflow-check` + `task.py spec-check --drift`.
- **Risk 4 — Hyperbolic prompt tone backfiring on routine checks**: User explicitly requested keeping the verbatim English sentence and adjusting later if real usage shows friction; pairing it with the **Anti-Bluff Downgrade Rule** limits bravado risk.
- **Rollback**: Repo template/dogfood/test edits revert cleanly in one git commit. External `com.ai-toolbox/skills/` edits are isolated additive sections plus one new file (`frontend-design/references/ui-slop-audit.md`) that can be reverted independently.
