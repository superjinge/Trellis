---
name: trellis-break-loop
description: "Deep bug analysis to break the fix-forget-repeat cycle. Analyzes root cause category, why fixes failed, prevention mechanisms, and captures knowledge into specs. Use after fixing a bug to prevent the same class of bugs."
---

# Break the Loop - Debug Escalation & Structural Prevention

Use this both **mid-debug** (when stuck after repeated failed fixes) and **post-fix** (to break the "patch -> forget -> repeat" cycle).

---

## Active-Debug Escalation Guard (`>= 2` Failed Attempts)

If the issue remains unresolved after `>= 2` failed fix attempts, **stop guessing and editing**:

1. **Establish a deterministic red-capable reproduction command** before touching code again.
2. **Minimize inputs & state** to the smallest failing case that still triggers the bug.
3. **Test one falsifiable hypothesis/probe at a time** — revert failed probes cleanly before trying the next.

### Discriminating-Evidence Rule (Avoid Blind Trial-and-Error)

List 2–3 competing hypotheses (`H1`, `H2`, `H3`) grounded in observed code/state. Before running the next experiment, ask:

> *"What observation would hold if `H1` is true and fail if `H2` is true?"*

Seek that discriminating evidence directly (repro/test output > logs > user report > hunch). Guard against confirmation bias (actively test against your favorite hypothesis) and anchoring (do not assume today's bug has yesterday's cause).

---

## Post-Fix 5-Dimension Root-Cause Analysis

### 1. Root Cause Category

| Category | Characteristics | Example |
|----------|-----------------|---------|
| **A. Missing Spec** | Undocumented cross-task invariant | New integration without error contract |
| **B. Cross-Layer Contract** | **Interface** between layers mismatched | Caller expects different payload/error shape |
| **C. Change Propagation Failure** | Edited one site, missed siblings | Changed contract, missed other callers |
| **D. Test Coverage Gap** | Unit test mocks out the broken **Seam** | Mocked pass hides real integration failure |
| **E. Implicit Assumption** | Hidden assumption about state/units/env | Seconds vs milliseconds, CWD vs repo root |

### 2. Why Fixes Failed (if applicable)

- **Surface Fix**: Patched symptom at caller instead of fixing the owning **Module** (**Locality**)
- **Incomplete Scope**: Fixed one branch/caller, missed sibling variants
- **Tool / Probe Limitation**: `grep` missed dynamic call site or repro masked real error
- **Mental Model**: Assumed behavior inside one layer instead of verifying across the **Seam**

### 3. 4-Tier Structural Prevention Funnel (Apply Top-Down)

Prefer structural guarantees over prose rules. Walk these 4 tiers in order:

1. **Module / Interface Design**: Fix the owning **Module**, narrow or deepen the **Interface**, and make the invalid state unrepresentable.
2. **Types / Lint / Script**: Enforce the invariant deterministically via type system, linter rule, or check script (`workflow-check` / `spec-check`).
3. **Seam Regression & Property/Invariant Test**: Lock the fix at the **Interface** (`The interface is the test surface`) so CI catches regressions automatically. For parser, state-machine, lock, serialization, or lifecycle bugs, extract the broken **implicit invariant**, hunt counterexamples, and prefer a **property-based or exhaustive state-transition test** over a single-point regression example.
4. **`trellis-update-spec` LAST**: Update `.trellis/spec/` **only** for durable cross-task traps that Tiers 1–3 cannot eliminate on their own.

### 4. Systematic Expansion (Sibling Sweep)

- **Sibling Issues**: Search for every other site sharing the same assumption or pattern.
- **Design Flaw**: Does a bloated God class or shallow pass-through hide ownership?
- **Process / Check Gap**: Should `trellis-check` or CI catch this class earlier?

### 5. Output Format

```markdown
## Bug Analysis: [Short Description]
- **Root Cause**: [A/B/C/D/E] — [Specific cause + file:line]
- **Why Prior Fixes Failed**: [Attempt 1..N or N/A]
- **4-Tier Prevention**:
  1. Module/Interface: [structural fix or N/A]
  2. Types/Lint/Script: [automated guard or N/A]
  3. Seam Regression Test: [test path + assertion]
  4. Durable Spec Candidate (`update-spec` last): [target spec or "None — covered by Tiers 1–3"]
- **Sibling Sweep**: [other sites checked/fixed]
```

---

## After Analysis: Next Action

- Implement Tiers 1–3 directly within task scope.
- Only if Tier 4 identified a **durable cross-task trap** passing the 6-month filter, invoke `trellis-update-spec` to merge/prune in place, then run and inspect stdout of:

```bash
python3 ./.trellis/scripts/task.py spec-check --drift
```
