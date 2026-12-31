---
name: trellis-before-dev
description: "Discovers and injects project-specific coding guidelines from .trellis/spec/ before implementation begins. Reads spec indexes, pre-development checklists, and shared thinking guides for the target package. Use when starting a new coding task, before writing any code, switching to a different package, or needing to refresh project conventions and standards."
---

Read the relevant development guidelines before starting your task.

Execute these steps:

1. **Read current task artifacts**:
   - `prd.md` for requirements and acceptance criteria
   - `design.md` if present for technical design
   - `implement.md` if present for execution order and validation plan

2. **Discover packages and their spec layers**:
   ```bash
   python3 ./.trellis/scripts/get_context.py --mode packages
   ```

3. **Identify which specs apply** to your task based on:
   - Which package you're modifying (e.g., `cli/`, `docs-site/`)
   - What type of work (backend, frontend, unit-test, docs, etc.)
   - Any spec/research paths referenced by the task artifacts

4. **Read the spec index** for each relevant module:
   ```bash
   cat .trellis/spec/<package>/<layer>/index.md
   ```
   Follow the **"Pre-Development Checklist"** section in the index.

5. **Read the specific guideline files** listed in the Pre-Development Checklist that are relevant to your task. The index is NOT the goal — it points you to the actual guideline files (e.g., `error-handling.md`, `conventions.md`, `mock-strategies.md`). Read those files to understand the coding standards and patterns.

6. **Always read shared guides**:
   ```bash
   cat .trellis/spec/guides/index.md
   ```

7. **For a non-trivial task, pass the Change Boundary & Owning-Module Gate before writing code.** Non-trivial means it touches more than one file, crosses a layer, changes a public **Interface**, or edits code you did not just write. Write down:
   - the smallest behavior gap between what happens now and what should happen
   - which owning **Module** holds that concept (**Locality**: fix at the owning **Module**, not where it is easiest to intercept via a caller workaround)
   - which files you expect to change, why each one is necessary, and what you are explicitly not doing in this task
   - how the design preserves **Depth** & **Leverage**:
     - Do **not** imitate bloated God classes or copy-paste conditional branches; isolate cohesive pure domain logic into a deep **Module** behind a narrow **Interface** (`Accept dependencies, don't create them`; `Return results, don't produce side effects`) so **The interface is the test surface**.
     - Apply the **Deletion Test** (do not add pass-through wrappers where deleting the **Module** makes complexity vanish instead of leaking to callers) and the Two-Adapter Rule (**One adapter = hypothetical seam; two adapters = real seam** — introduce a new **Seam**/**Adapter** only when two concrete variants/implementations exist).
     - Make surgical edits only; if a local refactor is needed, state the targeted fast verification (unit test / type-check / narrow lint) that proves behavior stayed unchanged.

   A small, single-file, well-scoped change does not need this written gate — apply the same principles directly.

   If the real scope turns out to be clearly larger than this, say so and why before continuing. Do not widen the change on your own.

8. Understand the coding standards and patterns you need to follow, then proceed with your development plan.
   - **Anti-Tweak-Spiral**: if 2–3 incremental local patches still leave edge-case cracks, stop layering patches and re-examine the owning **Module**'s state/interface model (or surface scope escalation).
   - **Unspecified Taste Decisions (omit if none)**: when reporting completion, list only genuine unprompted behavior/contract/fallback trade-offs made (`<file>:<line> - Chosen: <decision> | Considered: <alternatives> | Why: <rationale>`), omitting trivial naming/formatting.
   - **Unverified Surfaces**: disclose any mocked, untestable, or fragile paths remaining at handoff.

This step is **mandatory** before writing any code.
