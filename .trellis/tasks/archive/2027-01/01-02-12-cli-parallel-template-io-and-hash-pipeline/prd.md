# Child 12: CLI Update & Init — Zero-Copy LF Hash & Bounded-Parallel NVMe I/O

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `05-spec-and-workflow-validator-fastpath`
- **Owned Files / Boundary**: `packages/cli/src/utils/template-hash.ts`, `packages/cli/src/utils/file-writer.ts`, `packages/cli/src/utils/atomic-write.ts`, `packages/cli/src/utils/manifest-prune.ts`, `packages/cli/src/commands/update/template-collector.ts`, `packages/cli/src/commands/update/apply-and-reporting.ts`, `packages/cli/src/commands/update/snapshot-backup.ts`, `packages/cli/src/templates/extract.ts`, `packages/cli/test/commands/update*.test.ts`, `packages/cli/test/utils/template-hash*.test.ts`
- **Interfaces — Produces**:
  - Preserves public `computeHash`, `loadHashesChecked`, `commitHashManifestChanges`, `collectTemplateFiles`, and `applyTemplateWrites` contracts with zero-copy LF hashing, batched manifest writes, and bounded-parallel NVMe I/O.
- **Interfaces — Consumes**:
  - Contract **C-06** from `05-spec-and-workflow-validator-fastpath` (`packages/cli/src/utils/workflow-validator.ts`):
    - `export function validateWorkflowContent(content: string, options?: ValidateWorkflowOptions): WorkflowValidationResult`
    - `export function validateWorkflowFile(filePath: string, options?: ValidateWorkflowOptions): WorkflowValidationResult`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis test test/commands/update test/utils/template-hash && pnpm --filter @mindfoldhq/trellis typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 12-cli-parallel-template-io-and-hash-pipeline`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-python-hooks --raw`
- **Publish on completion**: post SHA-256 parity verification & temp-repo `init`/`update` before/after benchmark to `contracts-python-hooks` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (8P+2E cores, NVMe ~5 GB/s seq, queue depth > 1; Node v25.2.1 `os.availableParallelism()` = 10).
- **Baseline (`E-12`)**:
  - `computeHash` (`template-hash.ts:55-62`) runs `content.replace(/\r\n/g, "\n")` allocating a full normalized string copy on every file even when zero `\r` bytes exist (>99% of templates on POSIX).
  - Template reads, backups, writes, and `mkdirSync` calls run serially one file at a time, leaving NVMe queue depth at `1`.
  - Repeated manifest updates rewrite `.template-hashes.json` atomically per operation instead of batching once in memory.
- **Target**:
  - `3x–6x` speedup on full temp-repo `init` / `update` template corpus.
  - Zero extra string allocation in `computeHash` for LF-clean inputs.
  - Single atomic `.template-hashes.json` rename per `update` run.

## Requirements

1. In `computeHash(content)`, fast-path `!content.includes("\r")` (pass `content` directly to `createHash("sha256").update(content, "utf-8")` with zero regex/string copy); normalize `\r\n -> \n` only when `\r` is present.
2. Deduplicate `mkdir` calls via a per-batch `Set<string>` of already-created parent directories in `file-writer.ts` and `apply-and-reporting.ts`.
3. Add a bounded-concurrency async pool (default `Math.min(16, Math.max(4, os.availableParallelism() * 2))`) to parallelize template file reads (`extract.ts` / `template-collector.ts`), backup copies (`snapshot-backup.ts`), and template file writes (`apply-and-reporting.ts`) without exceeding EMFILE limits.
4. Keep `.template-hashes.json` updates batched in memory and committed in a single atomic `writeFileAtomic` call (preserving corrupt/unsupported-version refusal invariants!).

## Acceptance Criteria

- SHA-256 parity test covers LF, CRLF, lone `\r`, mixed endings, empty, and multi-byte UTF-8 inputs.
- Temp-repo `init` / `update` benchmark reports `3x–6x` wall-clock improvement and verifies `.template-hashes.json` is written exactly once per batch.
- All `update` and `template-hash` tests pass (no EMFILE errors, no partial writes, atomic rollback preserved).

## Out of Scope

- Changing `.template-hashes.json` v2 schema or conflict prompt UX.
- Editing `workflow-validator.ts` (owned by `05`).
