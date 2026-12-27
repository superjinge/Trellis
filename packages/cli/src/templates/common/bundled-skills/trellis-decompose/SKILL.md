---
name: trellis-decompose
description: "Break down large multi-module features, epics, or wide mechanical refactors into parent and child Trellis tasks with explicit dependency DAGs, tracer-bullet vertical slices, Expand-Contract refactors, and character-exact cross-task interface contracts. Use during Phase 1 planning when scope exceeds 12 files, spans 3+ modules/repositories, or exceeds a single <150K sub-agent context window."
---

# Trellis Decompose

Split large, clear-direction work into independently verifiable child Trellis tasks whose execution order, file ownership, and cross-task interface contracts are explicit before any child enters implementation.

## When to Use (Tier 3A / Cleared Tier 3B)

Use this skill during Phase 1 planning once product intent is clear and ANY of these thresholds hold:

- Estimated changes exceed **12 files** or cross **3+ modules / repositories**.
- A single `trellis-implement` sub-agent cannot hold the required specs, target code, and verification loop inside one **`<150K` context smart zone**.
- Multiple independent deliverables can be verified, checked, and archived separately under one parent task.

> **Fog Gate**: If requirements still have chained unknowns or uninspected legacy black boxes (Tier 3B foggy epic), clear the frontier first (e.g., via `wayfinder` or targeted research/prototype spikes) before locking the child task DAG.

**When NOT to decompose**: skip child splitting when changes fit cleanly inside `<= 12` files across `1–2` modules and a single `<150K` implement/check loop — unnecessary splits add ceremony without reducing integration risk.

## Step 1 — Choose Slicing Mode (Anti-Horizontal Rule)

**Ban pure horizontal layer/module slicing** (`DB task -> Service task -> UI task`) for feature work: it delays end-to-end integration until the final task, hides contract mismatches, and breeds patchwork interfaces. Pick the slicing mode that matches the work:

| Mode | Best For | Shape | Parallelizable? |
| --- | --- | --- | --- |
| **Mode A — Feature Epic** | Multi-slice product features | Optional `01-foundation-seam` + `02..N` vertical tracer bullets | Yes, across slices with disjoint boundaries |
| **Mode B — Wide Mechanical Refactor** | API renames, schema/call-site migrations | `01-expand` -> parallel module batches -> `final-contract` | Yes, across disjoint module batches |
| **Mode C — Frozen-Port Adapters** | Multiple drivers, providers, or platform integrations | `01-port-contract` + conformance tests -> parallel adapters | Yes, once port signature is frozen |

- **Mode A — Feature Epic (Default)**:
  - Optional **`01-foundation-seam`**: pure deep domain engine / shared schema + interface seam locked by interface-level unit tests (only when multiple slices share a non-trivial core).
  - **`02..N` Tracer-Bullet Vertical Slices**: each child delivers one narrow, observable end-to-end capability traversing **Schema -> Domain -> API -> UI** with its own passing acceptance criteria.
- **Mode B — Wide Mechanical Refactor**:
  - **`Expand` -> Parallel Module Batches -> `Contract`**:
    1. `01-expand`: introduce the new deep interface / dual-read or compatibility shim while keeping every existing caller green.
    2. `02..N` parallel module batches: migrate disjoint module groups onto the new contract (each batch stays green).
    3. `final-contract`: remove legacy shims, deprecated fields, and obsolete tests (`Replace, don't layer`).
- **Mode C — Frozen-Port Orthogonal Adapters**:
  - Freeze the shared **Port / Seam** contract and conformance test suite in `01-port-contract`, then fan out independent adapter implementations (`02-adapter-a`, `03-adapter-b`, ...) in parallel.

## Step 2 — Task Right-Sizing & Explicit Contracts

- **No empty scaffolding tasks**: fold config, types, and boilerplate into the first child task that produces testable behavior.
- **One smart zone, one check gate**: every child task must merit its own `trellis-check` pass and fit comfortably inside a single `<150K` sub-agent turn.
- **Mandatory Child Contract Header**: every child's `<child>/prd.md` MUST be the single authoritative owner declaring all five fields (if `<child>/implement.md` exists, reference `<child>/prd.md` instead of duplicating the 5 fields):
  - **`Blocked by`**: `none` or `<child-slug(s)>` (parent/child hierarchy alone never implies dependency order).
  - **`Owned Files / Boundary`**: exact target directories/modules. Siblings at the same DAG depth MUST have disjoint ownership so `/swarm` or `trellis channel` workers never collide.
  - **`Interfaces — Produces`**: exact module paths, exported function/class/type signatures, or API endpoint schemas exposed downstream.
  - **`Interfaces — Consumes`**: exact upstream signatures/contracts relied upon (or `none`).
  - **`Observable Verification`**: exact test, build, or runtime command proving the child's acceptance criteria pass.

## Step 3 — 5-Step Decomposition Self-Review

Before presenting the plan to the user, verify all five invariants:

1. **100% Parent AC Coverage**: every parent requirement and acceptance criterion maps to `>= 1` child task; no orphaned or unowned parent AC.
2. **Zero Vague Placeholders**: eliminate hand-wavy steps ("update callers as needed", "wire up remaining pieces") without turning the plan into copy-pasted full source scripts.
3. **Cross-Task Signature Parity**: every symbol, type, field name, and method signature in Task A's `Interfaces — Produces` matches Task B's `Interfaces — Consumes` character-for-character.
4. **Top-3 Cross-Slice Failure Modes**: explicitly identify the top 3 cross-slice risks (e.g., transaction boundary, migration rollback, legacy compatibility) and assign each to an owning child task.
5. **Parallel Frontier Disjointness**: confirm sibling tasks at the same DAG depth have zero overlapping `Owned Files / Boundary` paths.

## Step 4 — User Topology Approval Quiz (Mandatory Gate)

Unless the user already approved the exact child topology, present a concise **Task DAG Table** and stop for confirmation before creating child directories:

| Slug | Mode | Blocked by | Owned Boundary | Produces -> Consumes | Parent AC |
| --- | --- | --- | --- | --- | --- |
| `01-foundation-seam` | Foundation | `none` | `src/domain/billing/` | `calculateInvoice()` -> `none` | AC-1 |
| `02-slice-checkout` | Vertical | `01-foundation-seam` | `src/api/checkout/`, `src/ui/checkout/` | `POST /checkout` -> `calculateInvoice()` | AC-2, AC-3 |

Ask the user to confirm:
1. Task granularity (any slice too coarse for `<150K` or too fine to merit its own `trellis-check`?).
2. Dependency edges (`Blocked by`) and intended parallel frontier.

## Step 5 — Materialize Parent & Child Trellis Tasks

After topology approval:

1. Write the **Master Task DAG & Cross-Child Contract Matrix** (plus Top-3 Cross-Slice Failure Modes) into `<parent-dir>/design.md`.
2. Create each child task under the parent:

```bash
{{PYTHON_CMD}} ./.trellis/scripts/task.py create "<child title>" --description "<one-line summary>" --slug <slug> --parent <parent-dir> --no-start
```

   When linking an already-existing task instead of creating a new one:

```bash
{{PYTHON_CMD}} ./.trellis/scripts/task.py add-subtask <parent-dir> <child-dir>
```

3. Populate each child's `<child>/prd.md` with its mandatory 5-field contract header (and create `<child>/design.md` / `<child>/implement.md` referencing `<child>/prd.md` when complex).
4. **Never run `task.py start` on all children at once.** Keep blocked children in `planning` and start only the next unblocked child (or approved parallel frontier) after its Phase 1 review gate.
   - **Same-session `/swarm` parallel frontier**: the main coordinator starts each child in the approved frontier sequentially (`{{PYTHON_CMD}} ./.trellis/scripts/task.py start <child-A>`, then `{{PYTHON_CMD}} ./.trellis/scripts/task.py start <child-B> --switch`) so every child flips to `in_progress` with its own `start_commit`, then spawns one `/swarm` author per child with `workspace: "share"` and names `.trellis/tasks/<child-dir>` explicitly in each worker's `brief` (workers never run mutating `task.py` commands).

## Done Criteria

- `<parent-dir>/design.md` contains the approved **Master Task DAG**, **Cross-Child Contract Matrix**, and **Top-3 Cross-Slice Failure Modes**.
- Every child directory exists under `.trellis/tasks/` with `--parent <parent-dir>` linkage and a 5-field **Task Contract** (`Blocked by`, `Owned Files / Boundary`, `Interfaces — Produces`, `Interfaces — Consumes`, `Observable Verification`).
- Every parent AC maps to `>= 1` child, cross-task signatures match character-for-character, and parallel siblings own disjoint file boundaries.
- Children remain in `planning` until the user reviews and starts the next unblocked frontier.

## Reference

Read [references/decomposition-patterns.md](references/decomposition-patterns.md) for:
- Ready-to-copy `<parent-dir>/design.md` Master Task DAG & Contract Matrix template
- Child `prd.md` / `implement.md` contract header block template
- Tracer-Bullet vs Expand-Contract worked examples
- Parallel dispatch guardrails for `/swarm` and `trellis channel`
