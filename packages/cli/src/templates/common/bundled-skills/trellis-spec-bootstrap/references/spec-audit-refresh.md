# Spec Audit & Refresh Mode

Use this playbook to keep an existing `.trellis/spec/` tree accurate over time without re-reading every file or rewriting healthy rules.

> Routine per-task contract updates still belong in `trellis-update-spec` (Phase 3). Run Audit & Refresh Mode periodically, after major refactors, or whenever `spec-check --drift` lights up.

## 4-Step Closed Loop

### Step 1 — Mechanical Narrowing (`spec-check --drift --json`)

Run the deterministic drift report first:

```bash
python3 ./.trellis/scripts/task.py spec-check --drift --json
```

Build a prioritized Top-K candidate shortlist directly from the JSON output — **do not blindly read every file under `.trellis/spec/`**:

| Signal | What It Catches | Priority Action |
|---|---|---|
| `oversized` / `brokenLinks` / `orphans` / `deadGlobs` | Hard structural failures (truncation, missing docs, dead `paths:` globs) | Fix first |
| `staleSpecs` | Matched source files accumulated commits after the spec's last git commit (or `mtime` when `.trellis/` is gitignored) | Audit top entries by `commitsBehind` / `daysStale` |
| `deadCodeRefs` | Backtick-quoted repo paths in spec prose that no longer exist on disk | Verify renames/deletions against source |
| `overlappingGlobs` | Multiple non-index specs whose `paths:` globs match the same source files | Tighten globs or merge overlapping rules |
| `placeholders` | Residual `To be filled`, `TODO: fill`, `<!-- placeholder`, or `[placeholder]` markers | Fill with real rules or delete unused sections |
| `softOversized` | Specs above the soft character ceiling (`spec_injection.max_spec_chars`) | Slim down or split by cohesive topic |

### Step 2 — Cross-File Semantic Contradiction Check

Mechanical checks cannot detect two prose documents giving opposite instructions. Read the high-leverage navigation layer in full (small token cost, high signal):

1. Every `.trellis/spec/**/index.md` (especially `.trellis/spec/guides/index.md` if present).
2. Root project rule files (`AGENTS.md` / `CLAUDE.md` when present).

Look specifically for:
- Index table summaries or routing notes that contradict a newer detail spec.
- Old ownership/placement rules in `index.md` or `guides/` that disagree with `AGENTS.md`.
- Duplicate rules stated differently across two layers.

### Step 3 — Source-Truth Verification & In-Place Refresh

For each shortlisted spec and any contradiction found in Step 2, verify claims against current source files and `git log` (in large repos, optional read-only helper agents may inspect disjoint directories in parallel):

- **Rule still valid, examples/paths drifted**: Update the referenced file paths, symbols, or snippets in place so the baseline timestamp and code refs stay current.
- **Rule obsolete or contradicted by code**: Rewrite the rule to match real source behavior, or delete it if the feature/pattern was removed. Reconcile the matching `index.md` summary.
- **One-off ticket logs or changelog bloat**: Distill temporary ticket IDs and session narratives into durable invariants (or delete them).
- **Oversized files or overlapping `paths:` globs**:
  - Merge duplicated rules into a single canonical spec.
  - Narrow sibling `paths:` globs so each source file loads only the specs that truly govern it.
  - Split oversized specs along natural topic boundaries and update `index.md` links in the same pass.

Do not modify product source code during a spec audit unless the user explicitly asks for code changes.

### Step 4 — Deterministic Closeout

Verify structural health and re-check remaining drift signals:

```bash
python3 ./.trellis/scripts/task.py spec-check --strict
python3 ./.trellis/scripts/task.py spec-check --drift
```

Closeout checklist:
- `spec-check --strict` exits `0` (0 hard errors: no oversized files, broken links, orphans, or dead globs).
- All targeted `deadCodeRefs`, `placeholders`, and cross-file contradictions are resolved.
- Report a concise summary of updated/merged/split/deleted specs plus any intentionally deferred `--drift` warnings (for example, a stable rule whose code churn did not change the contract).
