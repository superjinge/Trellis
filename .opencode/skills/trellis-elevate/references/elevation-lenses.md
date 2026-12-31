# Elevation Lenses Reference

Read only the lens section(s) selected during Step 1 of `trellis-elevate`. Persist every completed audit to `{TASK_DIR}/research/<lens>-audit.md`.

## Audit Report Schema (`{TASK_DIR}/research/<lens>-audit.md`)

```markdown
# <Lens Name> Audit — <Target Scope>

- **Raw Materials Inspected**: <files, schemas, logs, profiles, golden fixtures>
- **Excluded / Out of Scope**: <surfaces not inspected or explicitly untouched>

| ID | File:Line | Smell / Failure Mode (Raw Evidence) | Deeper Non-Breaking Fix | External Verification Oracle | Breaking Risk | Conviction |
| --- | --- | --- | --- | --- | --- | --- |
| E-01 | `path/file.ts:42` | <concrete evidence> | <root-owner mechanism> | <objective executable check> | None / <details> | High / `[Low Conviction — Needs Spike / User Call: <weak link>]` |
```

---

## Lens 1 — Implicit State Machine & UX/DX/AX Elevation (`state-ux`)

**Raw materials to inspect**: domain reducers/stores, async request hooks, job/worker lifecycles, retry/cancel paths, CLI/API command handlers, error payloads, and UI status branches.

**Concrete smell signatures**:
- `>= 2` coupled boolean flags (`isLoading`, `isError`, `isEmpty`, `isRetrying`, `isDirty`) allowing impossible combinations.
- Scattered lifecycle status string mutations (`status = "done"`) across callers instead of one transition table in the owning module.
- Silent partial failure, ambiguous empty-vs-loading flashes, or callers forced to invoke methods in undocumented order.
- Friction across **UX** (confusing user states/recovery), **DX** (leaky options, loose `>= 4` params, unclear error contracts), or **AX** (ambiguous agent outputs, noisy prompts, unparseable state transitions).

**Deeper mechanism**: model explicit states, events, and legal transitions inside the owning module (discriminated unions / transition table) so illegal states become unrepresentable while keeping external caller signatures intact.

**External verification oracles**:
- Exhaustive `(state x event)` transition-table test proving every legal transition and asserting illegal transitions reject or no-op deterministically.
- Type-level exhaustiveness check (`never` branch / compiler error on unhandled state).
- Snapshot or schema-validation contract test verifying UX/DX/AX payloads remain backwards compatible.

---

## Lens 2 — 100x Performance & Bottlenecks (`perf-100x`)

**Raw materials to inspect**: SQL/ORM queries + `EXPLAIN` plans, hot loops, serialization/parsing pipelines, filesystem/network fan-out, lock contention sites, bundle/startup profiles, and real payload-size distributions.

**Concrete smell signatures**:
- `N+1` queries, per-item HTTP/RPC calls, or repeated synchronous filesystem walks inside loops.
- `O(n^2)` scans, repeated regex compilation, unnecessary full-tree deep clones, or redundant JSON parse/stringify cycles on hot paths.
- Unbounded memory accumulation, missing indexes on filter/join predicates, or lock/mutex held across external I/O.
- Work recomputed identically across callers/requests when a deterministic keyed cache, batch query, or streaming pass eliminates an order of magnitude of work.

**Deeper mechanism**: replace incremental micro-tweaks with the algorithmic, indexing, batching, or streaming structure that removes the dominant asymptotic or I/O cost term in the owning module.

**External verification oracles**:
- Repeatable before/after benchmark command with fixed representative input sizes (report p50/p95 or wall-clock time + peak memory / query count).
- `EXPLAIN` / query-count assertion proving `O(1)` queries instead of `O(n)`.
- Output-equivalence diff proving optimized output matches baseline byte-for-byte on golden fixtures.

---

## Lens 3 — Via Negativa Simplification (`via-negativa`)

**"Delete Half Without Breaking"** — subtract accidental complexity so the remaining system is smaller, deeper, and easier to reason about.

**Raw materials to inspect**: abstraction layers, wrapper classes/helpers, feature-flag branches, dead config knobs, duplicate validators/parsers, compatibility shims whose callers migrated, and test mocks propping up shallow seams.

**Concrete smell signatures**:
- Shallow pass-through wrappers failing the **Deletion Test** (deleting the module makes complexity vanish rather than scatter across callers).
- Single-implementation interfaces/factories with no real second adapter ("hypothetical seam").
- Parallel copy-paste branches implementing the same rule across platforms, routes, or formats instead of one table-driven helper.
- Speculative fallbacks for impossible states, unreferenced exports/flags, or stale dual-write paths after migration completion.

**Deeper mechanism**: collapse redundant indirection directly into the owning module, replace branching copies with one parameterized table/function, and remove provably dead code/shims without changing observable contracts.

**External verification oracles**:
- Zero-caller static proof (call-graph / grep / compiler unused-export check) before every deletion.
- Existing contract/integration test suite passing unchanged after subtraction (plus net lines/branches/files removed reported).
- Golden fixture parity confirming observable CLI/API/output behavior is preserved.

---

## Lens 4 — Implicit Invariants, Counterexamples & Property-Test Hardening (`invariants`)

**Raw materials to inspect**: parsers, serializers, state machines, concurrency/locking code, billing/rounding/allocation math, idempotency keys, migration scripts, and past bug-fix regressions.

**Concrete smell signatures**:
- Critical rules enforced only by caller convention or comments ("always sorted", "idempotent", "never negative", "round-trips losslessly", "safe under retry").
- Single-point example unit tests that pass while boundary inputs (empty, Unicode, duplicate, overflow, negative, zero, reordered, concurrent) break.
- Mocks that bypass the exact serialization, transaction, or locking seam where failures actually happen.
- Silent truncation, timezone/unit drift, or partial rollback leaving persisted state inconsistent.

**Deeper mechanism**: name each implicit invariant explicitly, hunt minimal counterexamples, enforce the invariant structurally in the owning module (types, atomic boundaries, deterministic canonicalization), and lock it with executable invariant tests.

**External verification oracles**:
- Property-based tests (`fast-check`, `hypothesis`, fuzzing, or seeded randomized generators) covering round-trip, idempotency, monotonicity, conservation, or ordering invariants with shrinking to minimal counterexamples.
- Exhaustive boundary/transition matrix or concurrency interleaving test exercising the real seam (not a mocked stand-in).
- Deterministically reproducible failure seed attached to every discovered counterexample.
