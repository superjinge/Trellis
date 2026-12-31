---
name: trellis-check
description: "Comprehensive quality verification: spec compliance, lint, type-check, tests, cross-layer data flow, code reuse, and consistency checks. Use when code is written and needs quality verification, before committing changes, or to catch context drift during long sessions."
---

# Code Quality Check

Comprehensive quality verification for recently written code across two axes: **PRD/Spec/Scope Fidelity** and **Module Depth & Anti-Patchwork Code Quality**, followed by **`P0`–`P3` graded disposition**.

---

## Step 1: Identify What Changed

Inspect every repository or linked worktree touched by this task (not only the main checkout CWD). If `task.json` records `worktree_path` or task artifacts list additional target repositories/worktrees, run the git commands against each target directory with `git -C <dir>`:

```bash
git diff --name-only HEAD
git status --short

# For linked worktrees or additional target repositories:
git -C <target-worktree-or-repo> diff --name-only HEAD
git -C <target-worktree-or-repo> status --short
```

## Step 2: Read Task Artifacts and Applicable Specs

Read the current task artifacts in order:

- `prd.md`
- `design.md` if present
- `implement.md` if present

```bash
python3 ./.trellis/scripts/get_context.py --mode packages
```

For each changed package/layer, read the spec index and follow its **Quality Check** section:

```bash
cat .trellis/spec/<package>/<layer>/index.md
```

Read the specific guideline files referenced — the index is a pointer, not the goal.

## Step 3: Run Project Checks

Run the project's lint, type-check, and test commands. Fix any failures before proceeding.

## Step 4: Dual-Axis Quality Audit

### Axis 1: PRD, Spec & Scope Fidelity

- **AC & Design Fidelity**: Every requirement and acceptance criterion in `prd.md`, `design.md`, and `implement.md` is satisfied with no unrequested behavior changes; also verify any `Unspecified Taste Decisions` reported during implementation against `prd.md`, `design.md`, and `.trellis/spec/`.
- **Spec Compliance & Hygiene**: Follows `.trellis/spec/` rules; linter and type-checker pass; no debug logging, suppressed warnings, or type-safety bypasses.
- **Test Coverage**: New **Module**/**Interface** → unit test at the **Interface** (`The interface is the test surface`); bug fix → regression test; changed behavior → existing tests updated.
- **Spec Sync (Report Only)**: Did this task surface durable patterns, conventions, or cross-task traps for `.trellis/spec/`?
  > Do **not** edit `.trellis/spec/` directly during check. Report concrete durable spec-update candidates (target spec path + one-line lesson) back to the main session so Phase 3 (`trellis-update-spec`) reviews and applies them cleanly.
- **Scope Discipline**: No unrequested tidying, no speculative abstractions/config for nonexistent variants (**One adapter = hypothetical seam; two adapters = real seam**), no defensive fallbacks for impossible states, and no files changed outside acceptance criteria.
- **Cross-Layer Dimensions (if changes touch 3+ layers or add new files)**:
  - **A. Data Flow**: Read (`Storage → Service → API → UI`) and write (`UI → API → Service → Storage`) flows preserve types/schemas and propagate errors cleanly.
  - **B. Code Reuse**: Searched for existing helpers (`grep -r`); only extracted values representing one stable concept whose callers must change together.
  - **C. Import/Dependency**: Correct relative/absolute imports and zero circular dependencies.
  - **D. Same-Layer Consistency**: Sibling callers/modules using the same concept stay consistent.

### Axis 2: Module Depth & Anti-Patchwork Code Quality (6 Checks)

1. **Owning-Module & Locality**: Does behavior live in the **Module** that owns the concept (**Locality**), or was a workaround bolted onto callers?
2. **Depth, Deletion Test & Anti-God-Class**: Are there shallow pass-through wrappers failing the **Deletion Test** (complexity vanishes if deleted), or bloated God classes piling unrelated responsibilities behind one **Interface**?
3. **Interface & State Pollution**: Does any **Interface** rely on mode-switching boolean flags, hide **implicit state machines** (coupled boolean flags or scattered lifecycle status mutations across callers instead of an explicit state machine in the owning **Module**), take `>= 4` loose parameters instead of a cohesive parameter object, or leak storage/ORM shapes?
4. **Reuse Failure & Copy-Paste Variants**: Did the change duplicate conditional branches across variants instead of sharing one parameterized helper or mapping table?
5. **Runtime & Error Discipline**: Are there loop I/O calls (`N+1` queries/requests), pre-commit async side effects, or empty `catch` blocks / swallowed error stack traces?
6. **Executable Blast-Radius Verification**: When changing a shared contract or **Seam**, did you run a targeted test or verification script exercising affected callers rather than relying on prose assumptions?

## Optional Deep Stack Audit (Pre-Commit / Multi-File)

On final pre-commit passes (`>3` files, security/concurrency/DB-sensitive changes, or PR review), if `code-review-expert` is installed, invoke its **Headless / Trellis Mode** (graceful no-op if absent):

- Match changed file globs and diff tokens against `references/custom/INDEX.md` (Layer 2 cross-repo stack traps) alongside `.trellis/spec/` (Layer 3 repo rules), and enforce 100% file coverage accounting.
- Separate discovered lessons into **Spec-Update Candidates** (repo-specific -> Phase 3.3 `.trellis/spec/`) vs **Custom-Reference Candidates** (cross-repo language/framework/DB pitfalls -> `code-review-expert/references/custom/`).
- For critical billing, clinical, or concurrency invariants requiring executable proof, escalate to `interrogate` when installed.

---

## Step 5: `P0`–`P3` Severity Grading & Graded Disposition

Classify every finding:

- **`P0` (Critical)**: Correctness defect, data loss, security vulnerability, or crash.
- **`P1` (High)**: **Module** ownership / **Seam** / **Interface** violation, scope widening, or severe design smell.
- **`P2` (Medium)**: Maintainability gap, missing edge-case or regression test, or non-blocking duplication.
- **`P3` (Low)**: Mechanical nit (formatting, lint, unused import, dead local branch).

Apply graded disposition strictly:

- **Mechanical & local issues** (lint/type nit, wrong import, dead branch, failing local assertion, obvious local `P2`/`P3` fix within task scope) → fix directly in place, then re-run project checks.
- **Judgment calls & cross-scope issues** (`P0`/`P1` **Module** ownership reassignment, **Interface**/**Seam** redesign, unapproved behavior changes, or fixes touching files outside task scope) → **do not rewrite silently**. Stop and report exact `file:line` evidence, severity, impact, and recommended fix.
- **Final-Pass High-Conviction Sign-Off (`Pass: final` / `Deep audit: required` / `[finish]` only; skip on `mid-iteration`)**: ask verbatim `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?` — never rubber-stamp an unverified assumption; run an executable check now or disclose it under `Issues Not Fixed` / `Unverified / Mocked Surfaces`.
