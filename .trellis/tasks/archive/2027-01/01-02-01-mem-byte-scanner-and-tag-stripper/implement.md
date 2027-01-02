# Implementation Plan — `01-mem-byte-scanner-and-tag-stripper`

See [./prd.md](./prd.md#task-contract) for the authoritative 5-field task contract.

## Steps

1. Run GitNexus `impact({target: "readJsonl", direction: "upstream"})` and `impact({target: "stripInjectionTags", direction: "upstream"})`.
2. Benchmark current `stripInjectionTags` (clean + tagged) and full-file `readJsonl` over a local corpus sample; record baseline numbers.
3. Implement `readJsonlTail`, `readJsonlFiltered`, and `fileMayContainAllTokens` in `packages/core/src/mem/internal/jsonl.ts`.
4. Precompile regexes + add fast-reject path in `packages/core/src/mem/dialogue.ts` preserving exact output semantics.
5. Add unit + `fast-check` property tests (UTF-8 split chunks, JSON `\uXXXX`/`\"`/`\\` escapes, tail order + `"stop"`, `stripInjectionTags` differential test vs legacy reference helper in test file) to `packages/core/test/mem/helpers.test.ts`.
6. Run verification: `pnpm --filter @mindfoldhq/trellis-core test test/mem/helpers.test.ts && pnpm --filter @mindfoldhq/trellis-core lint && pnpm --filter @mindfoldhq/trellis-core typecheck`.
7. Run benchmark comparison, `GitNexus detect_changes()`, `code-review-expert` Headless audit (`trellis-check`), and publish Contract C-01 verification + benchmark numbers to `perf-elevation-board` (`contracts-mem` & `benchmarks-ledger`).

## Rollback / Risk

- Strictly additive exports in `jsonl.ts` and drop-in pure optimization in `dialogue.ts`; revert cleanly via single branch commit if any differential test diverges.
