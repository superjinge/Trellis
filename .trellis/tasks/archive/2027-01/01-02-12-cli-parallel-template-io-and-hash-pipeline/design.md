# Design — `12-cli-parallel-template-io-and-hash-pipeline`

- **Owning Modules & Locality**: `packages/cli/src/utils/{template-hash,file-writer,atomic-write,manifest-prune}.ts`, `packages/cli/src/commands/update/{template-collector,apply-and-reporting,snapshot-backup}.ts`, `packages/cli/src/templates/extract.ts`.
- **Depth & Deletion Test**: All batching and bounded-parallelism live inside existing utility/update modules — no new public options or exported abstractions required.

## Technical Approach

1. **`computeHash` Zero-Copy Fast Path**:
   ```ts
   const normalized = content.includes("\r") ? content.replace(/\r\n/g, "\n") : content;
   return createHash("sha256").update(normalized, "utf-8").digest("hex");
   ```
   Preserves exact existing `\r\n -> \n` (leaving lone `\r` untouched, matching legacy contract!).
2. **Bounded Async File Pool**:
   - Use a 15-line inline helper (no new npm dependency) running up to `concurrency = Math.min(16, Math.max(4, os.availableParallelism() * 2))` in-flight `fs.promises` operations to saturate NVMe queue depth without risking `EMFILE`.
   - Deduplicate `mkdir(..., { recursive: true })` per unique dirname via `Set<string>` before fanning out file writes.
3. **Single-Write Manifest Commit**:
   - Ensure `commitHashManifestChanges` merges all new/updated/pruned entries in memory and performs a single `writeFileAtomic`.
