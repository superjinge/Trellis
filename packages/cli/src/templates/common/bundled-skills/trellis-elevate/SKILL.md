---
name: trellis-elevate
description: "Run read-only whole-codebase elevation and hardening audits — implicit state machines and UX/DX/AX polish, 100x performance bottlenecks, Via Negativa simplification (deleting half without breaking), and implicit invariants with counterexample/property tests — then convert surviving high-conviction campaigns into trellis-decompose parent/child task DAGs. Use when the user asks to audit, elevate, harden, simplify, or find 100x wins across a codebase or subsystem."
---

# Trellis Elevate

Convert open-ended codebase elevation requests into **evidence-backed, read-only audits** and **non-breaking `trellis-decompose` campaigns** with independent external verification oracles.

## Operating Contract

- **Read-only audit phase**: never mutate product code while running Steps 1–3. Persist findings exclusively inside `{TASK_DIR}/research/<lens>-audit.md`.
- **Non-breaking public contracts**: preserve existing public APIs, CLI flags, schemas, and caller behavior unless the user explicitly approves a breaking migration.
- **Deeper, not bigger**: inspect the rawest ground-truth material (wire payloads, schemas, SQL plans, flamegraphs/profiles, logs, golden fixtures) rather than digested summaries or wrapper abstractions.

## Step 1 — Scope & Lens Selection

1. Ensure a parent task exists (after task-creation consent):

   ```bash
   TASK_DIR=$({{PYTHON_CMD}} ./.trellis/scripts/task.py create "<short campaign title>" --description "<one-line summary>" --slug <slug>)
   ```

2. Confirm target subsystem(s) and select 1–4 lenses with the user (or infer from the request):
   - `state-ux` — Implicit State Machine & UX/DX/AX Elevation
   - `perf-100x` — 100x Performance & Bottleneck Elevation
   - `via-negativa` — Via Negativa Simplification ("Delete Half Without Breaking")
   - `invariants` — Implicit Invariants, Counterexamples & Property-Test Hardening

3. Read [references/elevation-lenses.md](references/elevation-lenses.md) for the smell signatures, audit table schema, and external verification oracles of the selected lens(es).

## Step 2 — Rawest-Material Read-Only Audit

For each selected lens, inspect real source files, schemas, queries, traces, tests, and fixtures directly (do not extrapolate from file names or prose docs):

1. Capture every concrete finding with:
   - exact `file:line` anchor
   - failure mode, bottleneck, bloat, or broken invariant observed from raw evidence
   - **proposed deeper specialist mechanism** within existing module boundaries (no speculative layers)
   - **independent external verification oracle** (objective benchmark, exhaustive state-transition matrix, property test, diff against golden output, or query plan — never "looks cleaner" or AI opinion)
2. Write the structured audit report to `{TASK_DIR}/research/<lens>-audit.md` using the schema in `references/elevation-lenses.md`.
3. Do not modify product source files or run mutating task commands beyond creating the parent task when authorized.

## Step 3 — Non-Breaking & High-Conviction Filter

Before proposing any implementation campaign:

1. Drop or rewrite any item that breaks an existing public contract without explicit user sign-off.
2. Separate quick reversible cleanups from structural **one-way-door** campaigns (state-machine refactors, storage/index changes, deletions of shared layers, invariant contract locks).
3. Run the **High-Conviction Gate** verbatim on every surviving recommendation:

   > `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?`

4. **Anti-Bluff Downgrade Rule**: if the answer is NO for any item, do not bluff certainty or push it into implementation — inspect the missing raw evidence immediately, drop the item, or isolate it as a bounded spike tagged `[Low Conviction — Needs Spike / User Call: <weak link>]`.

## Step 4 — Handoff to `trellis-decompose`

1. Group surviving high-conviction items into independent, non-overlapping campaigns (single-slice when `<= 12` files / `1–2` modules; otherwise load `trellis-decompose` to build a Master Task DAG).
2. Present the ranked campaign table (`Slug`, `Lens`, `Blocked by`, `Owned Boundary`, `Produces -> Consumes`, `External Oracle`, `Conviction`) and stop at the **Phase 1 review gate** for user topology approval.
3. Only after user approval, materialize child tasks under the parent:

   ```bash
   {{PYTHON_CMD}} ./.trellis/scripts/task.py create "<child title>" --description "<one-line summary>" --slug <slug> --parent <parent-dir> --no-start
   ```

4. Record each child's 5-field contract (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification` embedding the external oracle) inside `<child>/prd.md`. Keep all children in `planning` until the user explicitly starts the next unblocked frontier.

## Reference

- [references/elevation-lenses.md](references/elevation-lenses.md) — smell signatures, raw-material sources, external verification oracles, and `{TASK_DIR}/research/<lens>-audit.md` table schema for all 4 lenses.
