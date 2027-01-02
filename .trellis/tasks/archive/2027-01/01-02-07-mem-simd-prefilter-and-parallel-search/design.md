# Design — `07-mem-simd-prefilter-and-parallel-search`

- **Owning Modules & Locality**: `packages/core/src/mem/{search,sessions}.ts` and SQLite adapters `packages/core/src/mem/adapters/{opencode,zcode,devin}.ts`.
- **Depth & Deletion Test**: Centralizes the prefilter gate inside `sessions.ts` (one call site protects every JSONL platform) while leaving `searchInDialogue` a pure `O(H)` function over already-extracted turns.

## Technical Approach

1. **`sessions.ts` Prefilter Gate**:
   - Split & lowercase query tokens once (`tokens = kw.toLowerCase().split(/\s+/).filter(Boolean)`).
   - For JSONL-backed platforms (`claude`, `codex`, `pi`, `grok`, `antigravity`), check `fileMayContainAllTokens(s.filePath, tokens)` before extraction. For `antigravity`, also check sibling `transcript_full.jsonl` when it exists so truncated-then-hydrated content is never falsely rejected!
   - For `includeChildren`, evaluate each file in the family and short-circuit only if *none* of the candidate files could match (actually check token union across merged family carefully — if a multi-token query spans parent turn A + child turn B, do **not** reject a single file for missing token B; require each file only when `children.length === 0`, or check union of found tokens across `[parent, ...children]`).
2. **`search.ts` `O(H)` Excerpt Scoring**:
   - Count `totalTurns` inline without allocating a filtered `dialogue` array.
   - Because `hitPositions` is sorted ascending by `idx` (with each token index bit), compute `coverage` for window `[start, end)` in `O(1)` amortized using a sliding pointer / bitmask over `hitPositions` (falls back to direct slice check only when token count `> 31` or overlap boundary crosses a partial match).
3. **SQLite Adapters (`opencode`, `zcode`, `devin`)**:
   - Pass explicit `columns` arrays to `scanTable` and attempt `scanIndexPrefix` on `session_id` where an index exists (fallback to projected `scanTable` when `scanIndexPrefix` returns `null`).
