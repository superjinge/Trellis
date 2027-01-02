# Design — `01-mem-byte-scanner-and-tag-stripper`

- **Owning Modules & Locality**: `packages/core/src/mem/internal/jsonl.ts` and `packages/core/src/mem/dialogue.ts` (all dependencies are in-process / local-substitutable filesystem).
- **Depth & Deletion Test**: Three focused primitives behind small signatures (`readJsonlTail`, `readJsonlFiltered`, `fileMayContainAllTokens`) give all 8 mem adapters high **Leverage** without leaking chunk reassembly, UTF-8 byte slicing, or JSON escape safety into callers. Deleting them would force every adapter to re-implement backward `pread` and byte folding.
- **Sketch-2**: Rejected adding flag soup (`reverse?`, `prefilterTokens?`, `bytePredicate?`) to `readJsonl` (pollutes **Interface** and breaks **Depth**); kept `readJsonl` clean and added 3 minimal sibling functions at the same **Seam**.

## Technical Approach

1. **`jsonl.ts`**:
   - Reuse a single 256 KB `Buffer` per call; keep leftover bytes in a `Uint8Array` (avoid `Buffer.slice` string decoding for skipped lines).
   - `readJsonlTail`: `fs.fstatSync(fd).size` -> read backward windows of 64 KB (default `maxScanBytes = 256 * 1024`), carry partial leading line to prior chunk, emit parsed `{...}` objects from end toward start, stop on `"stop"`.
   - `readJsonlFiltered`: scan `0x0a` directly on `Buffer`; check `buf[lineStart] === 0x7b` and `lineBytePredicate(buf.subarray(lineStart, lineEnd))` before calling `buf.toString("utf8", ...)` + `JSON.parse`. Handle cross-chunk lines via `Buffer.concat`.
   - `fileMayContainAllTokens`: ASCII lowercase lookup table (`Uint8Array(256)`), track per-token found bitmask across chunks with `maxTokenLen - 1` overlap. On detecting non-ASCII token chars or `\u` escape sequence in chunk (when ASCII token contains a char that could be escaped), conservatively mark token as potentially present (0 false negatives).
2. **`dialogue.ts`**:
   - Precompile `INJECTION_TAGS_RE` (single alternation `<(tag1|tag2|...)[^>]*>[\s\S]*?<\/\1>` with `gi` flag — note backreference `\1` guarantees exact matching close tag identical to per-tag loop!). Verify equivalence on overlapping tag cases via property/fuzz test; fall back cleanly if nested same-family tags diverge.
   - Precompile `AGENTS_PREAMBLE_RE` and `MULTI_NEWLINE_RE`.
   - Fast path: if `text.indexOf("<") === -1 && text.indexOf("# AGENTS.md instructions for") === -1`, only collapse `\n{3,}` if `text.indexOf("\n\n\n") !== -1` and `trim()`.

## Invariants & Edge Cases

- `readJsonlFiltered` must never corrupt multi-byte UTF-8 sequences split across 256 KB boundaries because decoding happens only after locating complete `\n`-delimited raw byte lines.
- Empty/missing/unreadable files return cleanly with zero thrown errors, matching existing `readJsonl`.
- `fileMayContainAllTokens` with empty token array returns `true`; with JSON-escaped token substring returns `true`.
