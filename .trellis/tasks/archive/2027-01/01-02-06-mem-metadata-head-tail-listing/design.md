# Design — `06-mem-metadata-head-tail-listing`

- **Owning Modules & Locality**: `packages/core/src/mem/adapters/{antigravity,pi,claude,codex,grok}.ts` and `packages/core/src/mem/projects.ts`.
- **Depth & Deletion Test**: Eliminates full-file EOF scanning from listing paths while keeping every adapter's external metadata contract intact. Reuses `01` (`readJsonlTail`, `readJsonlFiltered`) and `02` (`SqliteScanOptions`) directly at their existing seams.

## Technical Approach

1. **Antigravity Listing Fast Path**:
   - Query `conversation_summaries` and `conversation_parents` with explicit `columns` projection via `SqliteScanOptions`.
   - Open `transcript.jsonl` once for head metadata (`created`, `hasUserInput`, `firstUserText`, and `cwd` only if DB catalog lacks `workspaces`), halting immediately via `"stop"` once satisfied.
   - Read `updated` via `readJsonlTail` stopping at the first `USER_INPUT` or `PLANNER_RESPONSE` timestamp from EOF (fallback to `statMtime`).
   - Only read middle bytes if `hasUserInput` or fallback `cwd` was genuinely absent from the head window.
2. **Pi Listing Fast Path**:
   - Use `readJsonlFiltered` on head for `type === "message"` / `"compaction"` / `"branch_summary"` / `"custom_message"` / `"session_info"` to resolve `hasDialogue` and `fallbackTitle` immediately; stop early when `explicitTitle` is not being sought (check tail for latest `session_info` + `lastActivityMs` via `readJsonlTail`).
   - Note: `pi` supports `session_info` rename anywhere in the file. To guarantee 100% parity with zero missed mid-file renames, run a raw-byte `readJsonlFiltered` check for `"session_info"` bytes only when `stat.size` exceeds head+tail windows — raw buffer byte scan skips >99.9% of non-`session_info` lines at >4 GB/s without calling `JSON.parse`!
3. **Claude / Codex / Grok**:
   - In `claude.ts`, merge `evt?.timestamp` and first-line fallback into a single head pass (remove second `readJsonlFirst` file open).
   - Ensure `codex.ts` and `grok.ts` keep `stat` checks after cheap path/cwd checks and avoid redundant opens.
