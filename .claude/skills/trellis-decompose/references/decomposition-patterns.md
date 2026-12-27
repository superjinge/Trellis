# Decomposition Patterns & Templates

Use these templates when authoring `<parent-dir>/design.md` and child task artifacts under `trellis-decompose`.

---

## 1. Parent `<parent-dir>/design.md` Master Task DAG & Contract Matrix

```markdown
## Master Task DAG

| Depth | Child Slug | Mode | Blocked by | Owned Files / Boundary | Parent AC Covered |
| --- | --- | --- | --- | --- | --- |
| 0 | `01-foundation-seam` | Foundation | `none` | `packages/core/src/billing/**` | AC-1 |
| 1 | `02-slice-invoice-pdf` | Vertical | `01-foundation-seam` | `packages/api/src/invoice/**`, `apps/web/src/invoice/**` | AC-2 |
| 1 | `03-slice-refund-flow` | Vertical | `01-foundation-seam` | `packages/api/src/refund/**`, `apps/web/src/refund/**` | AC-3 |
| 2 | `04-cleanup-legacy` | Contract | `02-slice-invoice-pdf`, `03-slice-refund-flow` | `packages/core/src/legacy-billing/**` | AC-4 |

## Cross-Child Contract Matrix (Character-Exact Signatures)

| Producer | Consumer(s) | Exported Symbol / Endpoint / Type Signature | Verification Test |
| --- | --- | --- | --- |
| `01-foundation-seam` | `02-slice-invoice-pdf`, `03-slice-refund-flow` | `computeLedgerDelta(input: LedgerInput): LedgerResult` (`packages/core/src/billing/ledger.ts`) | `pnpm --filter core test ledger.test.ts` |
| `01-foundation-seam` | `02-slice-invoice-pdf` | `type LedgerResult = { netCents: number; lines: LedgerLine[] }` | `pnpm --filter core typecheck` |

## Top-3 Cross-Slice Failure Modes

| # | Failure Mode | Impact | Owning Child | Mitigation / Rollback |
| --- | --- | --- | --- | --- |
| 1 | Transaction boundary split between ledger write and webhook dispatch | Uncommitted rows invisible to async consumer | `01-foundation-seam` | Register `afterCommit` hook in domain seam |
| 2 | Schema migration breaks rolling deploy of old API pods | 500s during blue/green rollout | `01-foundation-seam` / `04-cleanup-legacy` | Expand nullable column first; drop legacy column only in `04` |
| 3 | Duplicate sibling edits on shared barrel `index.ts` | Merge conflicts during parallel execution | `01-foundation-seam` | Pre-declare seam exports in `01`; slices import direct subpaths |
```

---

## 2. Child Contract Header Block (`<child>/prd.md`)

Place this block near the top of every child's `<child>/prd.md` as the single authoritative child contract (if `<child>/implement.md` exists, link back to `<child>/prd.md` rather than duplicating signatures):

```markdown
## Task Contract

- **Parent Task**: `.trellis/tasks/<MM-DD-parent-slug>`
- **Mode**: `Foundation` | `Vertical Slice` | `Expand` | `Refactor Batch` | `Contract` | `Adapter`
- **Blocked by**: `none` (or `01-foundation-seam`)
- **Owned Files / Boundary**: `packages/api/src/refund/**`, `apps/web/src/refund/**` (do NOT edit sibling-owned paths)
- **Interfaces — Produces**:
  - `POST /api/v1/refunds` -> `{ refundId: string; netCents: number }`
- **Interfaces — Consumes**:
  - `computeLedgerDelta(input: LedgerInput): LedgerResult` from `packages/core/src/billing/ledger.ts`
- **Observable Verification**:
  - `pnpm --filter api test refund.test.ts && pnpm --filter web test RefundDialog.test.tsx`
```

---

## 3. Worked Examples: Tracer-Bullet vs Expand-Contract

### Example A — Feature Epic (Mode A: Foundation Seam + Tracer-Bullet Slices)

**Anti-pattern (Banned Horizontal Split)**:
- `01-db-tables` -> `02-backend-services` -> `03-rest-endpoints` -> `04-frontend-ui`
- Fails because no slice is testable end-to-end until task 4; mismatched payload fields force rework across tasks 1–3.

**Good Split (Foundation + Vertical Tracer Bullets)**:
1. `01-pricing-engine` (*Foundation*, `Blocked by: none`): Pure pricing & tax engine behind `calculateQuote(cart): Quote` + interface unit tests.
2. `02-checkout-quote-slice` (*Vertical*, `Blocked by: 01-pricing-engine`): Narrow end-to-end path (quote column + `POST /quotes` + quote summary UI) verified by API + UI tests.
3. `03-coupon-override-slice` (*Vertical*, `Blocked by: 01-pricing-engine`): Independent end-to-end coupon path touching disjoint controller/UI files, parallelizable with `02`.

### Example B — Wide Mechanical Refactor (Mode B: Expand -> Batches -> Contract)

Goal: Replace legacy `getUser(id, includeRoles, includeDeleted)` across 45 callers in 4 packages with `findUser({ id, scope })`.

1. `01-expand-find-user` (*Expand*, `Blocked by: none`): Add `findUser(query: UserQuery)` in owning module, delegate legacy `getUser(...)` to `findUser(...)`, verify all existing tests stay green.
2. `02-migrate-auth-and-billing` (*Batch*, `Blocked by: 01-expand-find-user`): Migrate `packages/auth/**` and `packages/billing/**` callers; run both package test suites.
3. `03-migrate-api-and-admin` (*Batch*, `Blocked by: 01-expand-find-user`): Parallel with `02`; migrate `packages/api/**` and `packages/admin/**` callers.
4. `04-contract-remove-get-user` (*Contract*, `Blocked by: 02-migrate-auth-and-billing, 03-migrate-api-and-admin`): Verify zero callers remain (`rg "getUser\("`), delete legacy `getUser` shim and obsolete tests.

### Example C — Frozen-Port Orthogonal Adapters (Mode C)

Goal: Support S3, GCS, and local filesystem artifact storage behind one deep seam.

1. `01-storage-port-contract` (*Foundation / Port*, `Blocked by: none`): Define `ArtifactStore` interface (`put`, `get`, `delete`, `list`), shared error taxonomy, and a reusable `runArtifactStoreContractSuite(factory)` conformance test suite validated against the local adapter.
2. `02-adapter-s3` (*Adapter*, `Blocked by: 01-storage-port-contract`): Implement `packages/storage/src/s3/**` and pass `runArtifactStoreContractSuite`.
3. `03-adapter-gcs` (*Adapter*, `Blocked by: 01-storage-port-contract`): Parallel with `02`; implement `packages/storage/src/gcs/**` and pass `runArtifactStoreContractSuite`.

---

## 4. Parallel Dispatch Tips (`/swarm` & `trellis channel`)

- **Frontier-only parallelism**: dispatch only siblings at the same DAG depth whose `Blocked by` prerequisites are merged and green.
- **Hard file ownership**: copy each child's `Owned Files / Boundary` verbatim into the worker brief as both owned paths and forbidden paths for peers.
- **Isolated workspaces**: give parallel writing workers separate working copies (`workspace: "share"` / `"branch"` in `/swarm`, or dedicated git worktrees for `trellis channel` workers).
- **Main-session lifecycle ownership**: workers edit code and run their `Observable Verification` command; only the main coordinator runs `task.py start` / `task.py finish` / `task.py archive` and integrates completed frontiers into the parent check.
- **Same-session `/swarm` parallel frontier sequence**:
  1. Main coordinator starts each approved frontier child sequentially (`task.py start <child-A>`, then `task.py start <child-B> --switch`) so every child's `task.json` enters `in_progress` and stamps its own `start_commit`.
  2. Spawn one `/swarm` author per child with `workspace: "share"`, naming its exact `.trellis/tasks/<child-dir>` path and `Owned Files` in `brief` so the PreToolUse hook injects that child's own `implement.jsonl` / `check.jsonl` instead of a sibling's.
  3. Each worker edits, verifies, and commits locally on its isolated branch and reports branch + SHA (never running mutating `task.py` commands).
  4. Main coordinator merges completed worktree branches into the feature branch, runs cross-slice verification, and archives each finished child via `task.py archive <child-dir>`.

---

## 5. Parent Integration Verification Checklist (After Final Frontier)

Before archiving the parent task:

- [ ] Every child task in the Master Task DAG is checked and archived (or explicitly deferred with updated parent scope).
- [ ] Full cross-package build, type-check, and integration test suite pass on the merged branch.
- [ ] Every cross-slice failure mode listed in `<parent-dir>/design.md` has been exercised or verified.
- [ ] Any durable cross-task conventions discovered across slices were captured once in `.trellis/spec/` during Phase 3.3.
