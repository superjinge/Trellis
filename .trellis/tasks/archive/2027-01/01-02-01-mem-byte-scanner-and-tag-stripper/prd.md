# Child 01: Mem Byte Scanner, Tail JSONL Reader & Single-Pass Tag Stripper

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Foundation`
- **Blocked by**: `none`
- **Owned Files / Boundary**: `packages/core/src/mem/internal/jsonl.ts`, `packages/core/src/mem/dialogue.ts`, `packages/core/test/mem/helpers.test.ts`
- **Interfaces — Produces**:
  - `packages/core/src/mem/internal/jsonl.ts`:
    - `export function readJsonlTail<T>(file: string, onLineFromEnd: (obj: T) => unknown, maxScanBytes?: number): void`
    - `export function readJsonlFiltered<T>(file: string, lineBytePredicate: (lineBuf: Uint8Array) => boolean, onLine: (obj: T) => unknown): void`
    - `export function fileMayContainAllTokens(file: string, asciiOrUtf8TokensLower: readonly string[]): boolean`
  - `packages/core/src/mem/dialogue.ts`:
    - `export function stripInjectionTags(text: string): string`
- **Interfaces — Consumes**: `none`
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core test test/mem/helpers.test.ts && pnpm --filter @mindfoldhq/trellis-core typecheck`

## Trellis Channel Coordination

- **Worker handle**: `--as 01-mem-byte-scanner-and-tag-stripper`
- **Forum threads**: `contracts-mem`, `benchmarks-ledger` on `perf-elevation-board`
- **Publish on completion**:
  ```bash
  trellis channel post perf-elevation-board comment --thread contracts-mem --as 01-mem-byte-scanner-and-tag-stripper --stdin
  trellis channel post perf-elevation-board comment --thread benchmarks-ledger --as 01-mem-byte-scanner-and-tag-stripper --stdin
  trellis channel send perf-elevation-bus --as 01-mem-byte-scanner-and-tag-stripper --to coordinator --stdin
  ```

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (204.8 GB/s DRAM, ~5 GB/s NVMe seq, Node v25.2.1).
- **Baseline (`E-01`)**: `readJsonl` (`339/812` CPU samples) + `Buffer.prototype.slice` (`285/812` samples) + `stripInjectionTags` (`13/812` samples, 18 dynamic `new RegExp` compilations per call + 20 full-string passes).
- **Target**:
  - `stripInjectionTags`: `> 500 MB/s` on clean text (fast-reject on absence of `<` and `# AGENTS.md`), `> 10x` speedup on tagged text, byte-for-byte output equivalence.
  - `fileMayContainAllTokens`: raw buffer byte scan at `> 4 GB/s` with **0 false negatives**.
  - `readJsonlTail`: `O(tail_bytes)` backward chunked `pread` with zero full-file read.

## Requirements

1. Add `readJsonlTail<T>` scanning backward from EOF in fixed chunks (default bounded `maxScanBytes`), stopping immediately on `"stop"` return, and preserving UTF-8 line boundaries across chunk edges.
2. Add `readJsonlFiltered<T>` scanning raw `Uint8Array` line slices (`indexOf(0x0a)`) and invoking `JSON.parse` only when `lineBuf[0] === 0x7b` AND `lineBytePredicate(lineBuf)` returns `true`.
3. Add `fileMayContainAllTokens` performing ASCII case-insensitive raw-byte scanning across 256 KB chunks with escape-safe overlap handling: if a file contains `\uXXXX` or a token contains escapable/non-ASCII characters, conservatively fall back to returning `true` for that token so **zero false negatives** can ever occur.
4. Precompile `stripInjectionTags` regexes once at module load and short-circuit immediately when neither `<` nor `# AGENTS.md instructions for` appears in `text` (and only run newline collapse if `\n\n\n` exists or leading/trailing whitespace exists).

## Acceptance Criteria

- Byte-for-byte `stripInjectionTags` equivalence across clean, multi-tag, nested, AGENTS.md preamble, and Unicode corpora.
- `fast-check` property tests verifying split-chunk UTF-8 multibyte safety, tail-order equivalence, and 0 false negatives for `fileMayContainAllTokens` on JSON-escaped (`\"`, `\\`, `\n`, `\uXXXX`) payloads.
- Measured before/after throughput table posted to `benchmarks-ledger`.

## Out of Scope

- Changing adapter callers (owned by `06` and `07`).
- Adding any persistent cache or sidecar index.
