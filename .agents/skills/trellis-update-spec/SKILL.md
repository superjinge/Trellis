---
name: trellis-update-spec
description: "Captures executable contracts and coding conventions into .trellis/spec/ documents. Use when learning something valuable from debugging, implementing, or discussion that should be preserved for future sessions."
---

# Update Code-Spec - Capture Durable Executable Contracts

Use this during Phase 3 (or after fixing a non-obvious trap) to decide whether `.trellis/spec/` needs a durable update—and if so, to supersede and prune specs cleanly in place.

---

## Step 1: 6-Month Cross-Task Durability Filter (Gate First)

Before editing any file, test whether the insight belongs in `.trellis/spec/`:

> **"Will this prevent a real bug or wrong design 6 months from now across unrelated tasks?"**

**`No durable spec update needed` is a first-class valid conclusion.** Skip `.trellis/spec/` updates when the finding is:

- Answerable by a 1-command repo lookup (`rg`, reading a function, checking `package.json`)
- A point-in-time file inventory, private-helper roster, or stale cache of code structure
- Already enforced deterministically by types, linters, schema validators, or automated tests
- A one-off task workaround, ticket progress note, or host-specific IDE runbook

Update `.trellis/spec/` ONLY for durable cross-task knowledge:
- Non-obvious cross-layer or external **Interface** contracts, invariants, and error matrices
- Hard-won architectural decisions and why rejected alternatives fail
- Cross-task traps and invariants that static checks cannot catch on their own

---

## Step 2: Code-Spec vs Guide Placement

```
.trellis/spec/
├── <package>/<layer>/   # Concrete code-specs (narrow, non-overlapping paths: globs)
│   ├── index.md         # Layer overview, Pre-Development Checklist, Quality Check
│   └── *.md             # Domain-scoped executable contracts
└── guides/              # Cross-package thinking checklists (NOT code-specs)
    ├── index.md
    └── *.md
```

| Type | Location | Put Here | Keep Out |
|------|----------|----------|----------|
| **Code-Spec** | `<package>/<layer>/*.md` | Concrete signatures, contracts, invariants, validation/error matrices, Wrong vs Correct pairs | Generic advice, ticket logs, overlapping `paths:` globs |
| **Guide** | `guides/*.md` | Short cross-package thinking checklists pointing to specs | Detailed layer rules duplicated from `<package>/<layer>/*.md` |

Use narrow, non-overlapping `paths:` frontmatter globs on `<package>/<layer>/*.md` so hook injection loads only the specs relevant to edited files.

---

## Step 3: Supersede & Prune In-Place

1. **Read Target + Sibling Specs First**:
   ```bash
   cat .trellis/spec/<package>/<layer>/index.md
   cat .trellis/spec/<package>/<layer>/<file>.md
   ```
   Check sibling files in the same layer to avoid duplicating or contradicting existing rules.
2. **Merge, Replace, or Delete — Never Append Forever**:
   - Edit the owning section in place when a contract evolves.
   - Delete or rewrite superseded/contradicted rules immediately instead of adding stacked `## Scenario:` addenda.
   - Keep rules concise and concrete: state the invariant, **Interface**/contract, failure mode, and WHY.
3. **Hard Bans (Zero Task Noise)**:
   - Never write ticket/task IDs (`Task 7`, `Issue #123`), dates, private-helper rosters, or raw test/CLI output dumps.
4. **Size Budgets (Anti-Bloat Gate)**:
   - Stay within `spec_injection.max_spec_chars` (default **9,400 chars**, ~250 lines) per spec file so on-demand hooks and sub-agents never truncate the tail.
   - Never exceed `context_injection.max_file_bytes` (default **32 KB** in `.trellis/config.yaml`).
   - If an edit pushes a spec past `max_spec_chars`, prune/compress stale prose first or split along cohesive sub-domain **Seams** with non-overlapping `paths:` globs and update `index.md`.

---

## Step 4: Verify with `spec-check --drift`

Always run the deterministic spec health and drift check **after** your final edit:

```bash
python3 ./.trellis/scripts/task.py spec-check --drift
```

> **CRITICAL**: `spec-check --drift` exits `0` on soft-cap or drift `[WARN]` output. Never chain it blindly with `&&` and assume green — inspect stdout directly.

Fix all hard errors (oversized `> max_file_bytes`, broken links, invalid globs) and resolve `[WARN]` items (soft-cap `> max_spec_chars`, orphan specs, dead `paths:` globs, drifted code anchors) on touched specs. Report any intentionally remaining `[WARN]` explicitly.

---

## Slimming & Cleanup Mode

When `spec-check --drift` or HUD surfaces oversized specs, drift, orphans, or overlapping globs:

1. Run `python3 ./.trellis/scripts/task.py spec-check --drift --json` for the exact deterministic inventory.
2. **`P0`**: Split files exceeding `max_file_bytes` or `max_spec_chars` along sub-domain **Seams**; tighten overlapping `paths:` globs; fix broken links and orphan `index.md` entries.
3. **`P1`**: Prune one-off ticket prose, stale helper rosters, raw CLI dumps, and rules already enforced by tests/linters or duplicated across skills/guides.
4. Re-run `python3 ./.trellis/scripts/task.py spec-check --drift` and inspect stdout until clean.

---

## Quality Checklist

- [ ] Passed the 6-month cross-task durability filter (or explicitly concluded `No durable spec update needed`).
- [ ] Read target spec and siblings first; merged/replaced/deleted superseded rules in place.
- [ ] Placed concrete contracts in `<package>/<layer>/*.md` (narrow non-overlapping `paths:`) and cross-package checklists in `guides/*.md`.
- [ ] Zero ticket IDs, dates, private-helper rosters, or test/CLI output dumps.
- [ ] File stays within `spec_injection.max_spec_chars` (default 9,400 chars) and below `context_injection.max_file_bytes` (32 KB).
- [ ] Ran `python3 ./.trellis/scripts/task.py spec-check --drift` after the final edit and inspected stdout for errors and `[WARN]`.

---

## Relationship to Other Commands

- ``break-loop` (Trellis command)` — deep bug analysis; routes durable cross-task traps here last
- ``update-spec` (Trellis command)` — durability gate, in-place supersede/prune, and `spec-check --drift`
- ``finish-work` (Trellis command)` — session wrap-up after spec sync and commits
