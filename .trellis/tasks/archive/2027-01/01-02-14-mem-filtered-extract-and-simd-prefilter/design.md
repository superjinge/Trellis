# Design — `14-mem-filtered-extract-and-simd-prefilter`

Uses `codebase-design` exact vocabulary (**Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**).

## Problem & Root Cause

Frontier 1 profiling exposed the final two bottlenecks in `mem` search:
1. Inside `mem/internal/jsonl.ts`, `fileMayContainAllTokens` still loops over single-byte anchors in JS (`267 ms` vs `~79 ms` raw `Buffer.indexOf`) and allocates fresh 256 KB scan buffers per file (~170 MB churn). In `mem/sessions.ts`, family pre-filtering can open and scan the same file once per token.
2. Across the 5 JSONL **Adapters** (`antigravity`, `pi`, `claude`, `codex`, `grok`), dialogue extraction still calls `readJsonl`, paying UTF-8 decode + `JSON.parse` on 63–70% non-dialogue lines (`1172 ms` out of `1551 ms`).

## Chosen Interface & Seam Design

- **Deepen the Existing `internal/jsonl.ts` Seam**:
  - Keep `readJsonlFiltered` and `fileMayContainAllTokens` **Interfaces** intact and add `filesMayContainAllTokens(files, tokens)` so multi-file (`transcript.jsonl` + `transcript_full.jsonl`, parent + children) token union runs in one matcher pass with **Locality** inside one **Module**.
  - Inside `chunkMatchesByteToken`, test `matcher.lowerBuf` via one native C++ `memmem` call first, then scan only the rarest adjacent 2-byte case-variant pairs (`pairVariants`), preserving exhaustive ASCII case coverage at DRAM scan speed.
- **Adapter-Local Byte Predicates with Zero-False-Negative Escape Bailout**:
  - Each JSONL **Adapter** owns its format-specific raw-byte predicate (preserving format **Locality**), unconditionally bailing out to `JSON.parse` on `\u` escapes or non-canonical layouts.
  - `pi.ts` preserves the `parentId` tree invariant by emitting lightweight `{ type: "noop", id, parentId }` stubs for skipped canonical lines rather than dropping nodes from `byId`.
- **Rejected Alternative**: Caching parsed dialogue turns on disk (violates statelessness invariant and hides slow parsing behind a crutch).
