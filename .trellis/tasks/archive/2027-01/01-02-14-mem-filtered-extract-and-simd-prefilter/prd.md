# Child 14: Mem Search & Extract — 2-Byte SIMD Anchor Prefilter & Filtered Dialogue Parse

## Task Contract

- **Parent Task**: `.trellis/tasks/01-02-physics-perf-elevation`
- **Mode**: `Vertical Slice`
- **Blocked by**: `06-mem-metadata-head-tail-listing`, `07-mem-simd-prefilter-and-parallel-search`
- **Owned Files / Boundary**: `packages/core/src/mem/internal/jsonl.ts`, `packages/core/src/mem/sessions.ts`, `packages/core/src/mem/adapters/antigravity.ts`, `packages/core/src/mem/adapters/pi.ts`, `packages/core/src/mem/adapters/claude.ts`, `packages/core/src/mem/adapters/codex.ts`, `packages/core/src/mem/adapters/grok.ts`, `packages/core/test/mem/helpers.test.ts`, `packages/core/test/mem/api.test.ts`, `packages/core/test/mem/adapters-antigravity.test.ts`, `packages/core/test/mem/adapters.test.ts`
- **Interfaces — Produces**:
  - `packages/core/src/mem/internal/jsonl.ts`:
    - `export function filesMayContainAllTokens(files: readonly string[], asciiOrUtf8TokensLower: readonly string[]): boolean`
    - Accelerated `fileMayContainAllTokens` (same signature) using 2-byte native `memmem` anchor pairs and a re-entrancy-safe shared scan buffer.
  - Preserves all public `mem` adapter and search APIs (`extractDialogue`, `collect*TurnsAndEvents`, `searchMemSessions`) with **0** session/turn mismatches across the full 669-session corpus.
- **Interfaces — Consumes**:
  - Contract **C-01** from `01-mem-byte-scanner-and-tag-stripper` (`readJsonlFiltered`, `fileMayContainAllTokens`).
  - Frontier 1 baselines from `06-mem-metadata-head-tail-listing` and `07-mem-simd-prefilter-and-parallel-search`.
- **Observable Verification**:
  - `pnpm --filter @mindfoldhq/trellis-core build && pnpm --filter @mindfoldhq/trellis-core test test/mem/` + full 669-session differential parity check (`extractDialogue` turn-by-turn + `searchMemSessions` on 6+ diverse queries) showing **0 mismatches** and `searchMemSessions("trellis channel") < 400 ms`.

## Trellis Channel Coordination

- **Worker handle**: `--as 14-mem-filtered-extract-and-simd-prefilter`
- **Upstream pull before coding**: `trellis channel thread perf-elevation-board contracts-mem --raw`
- **Publish on completion**: post 669-session differential parity proof (0 mismatches) + before/after prefilter & search timings to `contracts-mem` and `benchmarks-ledger`, then notify `coordinator` on `perf-elevation-bus`.

## Hardware Physics Budget & Baseline

- **Host**: Apple M1 Pro (32 GB LPDDR5 @ 204.8 GB/s, NVMe ~5 GB/s seq).
- **Frontier 1 Baseline (after `06` + `07`)**:
  - `searchMemSessions("trellis channel")` on 669 real local sessions: `1551.3 ms` (down from original `2747.7 ms`).
  - Breakdown: `328/669` sessions (`182 MB`) pass token prefilter; `extract()` across `antigravity`, `pi`, `claude`, `codex`, and `grok` consumes `1172 ms` because `readJsonl` eagerly UTF-8 decodes and `JSON.parse`s 63–70% non-dialogue lines (`GENERIC`, `toolResult`, `usage`, `reasoning`, `event_msg`, `function_call_output`).
  - `fileMayContainAllTokens` consumes `267 ms` vs `~79 ms` raw `Buffer.indexOf` due to single-byte anchor JS loops + ~170 MB transient `Buffer.allocUnsafe` allocations.
- **Target**:
  - `fileMayContainAllTokens` / `filesMayContainAllTokens`: `<= 100 ms` across 669 sessions (`~2.7x–3.4x` faster).
  - `searchMemSessions("trellis channel")`: `< 400 ms` (`~4x` faster than Frontier 1, `~7x–10x` faster than original `2747.7 ms`).
  - **Zero** false negatives and **zero** dialogue/search mismatches across all 669 real local sessions.

## Requirements

1. **2-Byte Native `memmem` Anchor Prefilter & Shared Buffer (`jsonl.ts`)**:
   - Add `lowerBuf: Buffer` and rarest adjacent 2-byte `pairPos` / `pairVariants` (`1..4` ASCII case variants) to `ByteTokenMatcher`.
   - In `chunkMatchesByteToken`: fast-path `view.indexOf(matcher.lowerBuf, 0) !== -1` first; for `len === 1` check `anchorHi`; for `len >= 2` scan `pairVariants` with `verifyAsciiLowerAt`.
   - Reuse module-level `SHARED_SCAN_BUF` (`CHUNK + 4096`) guarded by a re-entrancy boolean flag (falling back to `Buffer.allocUnsafe` if nested or `overlap > 4096`).
   - Export `filesMayContainAllTokens(files, tokens)` keeping one `matchers` state across `files` and returning `true` immediately when `remaining <= 0` (skipping missing optional files like `transcript_full.jsonl`; returning `false` if zero files opened and `matchers.length > 0`).
2. **Single-Pass Family Prefilter (`sessions.ts`)**:
   - Route `sessionMayContainAllTokens` (passing `[s.filePath, antigravityFullTranscriptPath(s.filePath)]` for `antigravity`) and `familyMayContainAllTokens` (all JSONL member paths) through `filesMayContainAllTokens` so no file is opened/scanned more than once per search.
3. **`pi.ts` Multi-`"role":` Probe Guard**:
   - Harden `isMaybeUserOrAssistantMessage` so nested `"role":` fields before byte 256 cannot cause a false negative; return `false` only when `"type":"message"` explicitly has `"role":"toolResult"` or `"role":"bashExecution"` as the message role inside `"message":{` (otherwise scan `full`).
4. **Zero-False-Negative `readJsonlFiltered` Dialogue Extraction Across All 5 JSONL Adapters**:
   - **Universal rule**: every predicate MUST return `true` when `lineBuf.includes(BACKSLASH_U)` (`\u`).
   - `antigravity.ts`: split `buildAntigravityTurnsAndEvents(s, includeEvents)` (`antigravityExtractDialogue` passes `false`, `collectAntigravityTurnsAndEvents` passes `true`). Use `readJsonlFiltered` keeping `USER_INPUT`/`PLANNER_RESPONSE` with `"content"` (plus `tool_calls` + `task.py` when `includeEvents === true`). Keep `neededByLine` fallback line numbering 100% identical (use `readJsonl` when `neededByLine.size > 0`; filter `loadFullTranscriptContents` when `neededByLine.size === 0`).
   - `pi.ts`: preserve `parentId` chain and `leaf` selection! For provably non-dialogue canonical lines (e.g. `toolResult`, non-event `bashExecution`, `thinking_level_change`, `model_change`), extract ASCII-no-escape `"id"` and `"parentId"` from the first 256 bytes and push lightweight `{ type: "noop", id, parentId }` without UTF-8 decoding or `JSON.parse`-ing the full line; fall back to `JSON.parse` whenever `id`/`parentId` is missing, escaped, or non-canonical.
   - `claude.ts`: filter `claudeExtractDialogue` (and `collectClaudeTurnsAndEvents` preserving `tool_use` + `task.py`) via `readJsonlFiltered`, skipping known non-dialogue top-level types and structural `tool_result` user-array messages while guarding against `"content":[` appearing inside user string text.
   - `codex.ts`: split `collectCodexTurnsAndEvents(s, warnings, includeEvents = true)` (`codexExtractDialogue` passes `false`); filter via `readJsonlFiltered`, preserving `\u`, `"compacted"`, `"message"`/`"agent_message"`, and `includeEvents && "function_call" && "task.py"`, while fast-rejecting canonical `event_msg`, `function_call_output`, `reasoning`, `turn_context`, and `session_meta` lines from the first ~140 bytes.
   - `grok.ts`: split `collectGrokTurnsAndEvents(s, warnings, includeEvents = true)` (`grokExtractDialogue` passes `false`); filter via `readJsonlFiltered` keeping `\u`, `"user"`, or `"assistant"`.
5. Add unit/escape/edge-case tests in `helpers.test.ts`, `api.test.ts`, `adapters-antigravity.test.ts`, and `adapters.test.ts` (including `\uXXXX`-escaped types, literal `"content":[` inside user text, multi-`"role":` Pi entries, `pi` parent-chain continuity through skipped `toolResult` lines, and `filesMayContainAllTokens` split-token / missing-file cases).

## Acceptance Criteria

- All `packages/core/test/mem/` tests pass.
- Full differential parity across all real local sessions (`extractDialogue` turn-by-turn + `searchMemSessions` on `"trellis channel"`, `"sqlite"`, `"worktree"`, `"UnicodeEncodeError"`, `"compaction"`, `"antigravity"`) reports **0 mismatches**.
- `searchMemSessions("trellis channel")` runs `< 400 ms` and `fileMayContainAllTokens` / `filesMayContainAllTokens` runs `<= 100 ms`.
- Zero false negatives on Unicode/escape/multi-role adversarial tests.

## Out of Scope

- Persistent caches or index files (`trellis mem` stays strictly stateless).
- Modifying SQLite adapters (`opencode`, `zcode`, `devin`) or `search.ts` unless a parity defect requires it (report first if discovered).
- Modifying `packages/cli/**`.
