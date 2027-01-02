# Design — `03-channel-lock-and-single-fd-append`

- **Owning Modules & Locality**: `packages/core/src/channel/internal/store/{lock,seq,events}.ts` (local-substitutable filesystem seam).
- **Depth & Deletion Test**: Keeps atomic locking, torn-tail truncation, sidecar reconciliation, and byte-level pagination hidden inside the existing store modules — callers keep clean async signatures with zero FD/lock leakage.
- **Sketch-2**: Rejected adding a separate `.index` offset file (breaks crash-safety and creates dual source of truth); backward/interpolated chunk reads on `events.jsonl` directly achieve `< 0.5 ms` `O(page_bytes)` with zero extra files to corrupt.

## Technical Approach

1. **`lock.ts`**:
   - Start retry at `0.25 ms` (or `setImmediate` on first contention retry when `opts.retryIntervalMs` is unset), double up to `8 ms` with uniform `[0.5x, 1.5x]` jitter. Only call `stealStaleLockSync` once per holder PID or after a backoff threshold to avoid hammering `fs.readFileSync` + `kill(pid, 0)` on live contention!
   - Keep `ensureDir` guarded so `tryAcquireLockSync` skips `mkdirSync` when the directory already exists (fallback on `ENOENT`).
2. **`seq.ts` + `events.ts`**:
   - Add internal FD-accepting helpers `truncateIncompleteTailFd(fh, size)` and `readLastJsonlSeqFd(fh, size)` so `appendEventWithGuard` / `appendEventFast` open `events.jsonl` once with `a+` (or `r+` + create) and reuse the FD for truncation, tail seq read, and `write`.
   - Maintain `ensureChannelDir` fast path (avoid `fsp.mkdir(..., { recursive: true })` when `ENOENT` did not occur).
   - For `readChannelEvents`:
     - `limit` only: read backward in 64 KB chunks until `limit` valid events collected, reverse to ascending.
     - `beforeSeq`: read backward from EOF (or skip past tail if `beforeSeq` is far behind using byte-offset seek probe comparing sampled line `seq`), collect up to `cap` events with `seq < beforeSeq`, return ascending.
     - `afterSeq`: probe tail first (common polling/resume case where `afterSeq` is near `lastSeq` returns in 1 `pread`!); fall back to bounded reverse-locate of `afterSeq` then forward read of `cap` events.
   - `readChannelHeadAndTailEvents`: read first chunk (until first `\n` for `first`), read tail chunk (last 64 KB expanding only if needed for `tailLimit`), return `{ first, tail, lastSeq, fileBytes }`.

## Invariants & Edge Cases

- Missing trailing `\n` must always be truncated before `lastSeq` is computed and before any new event is appended.
- `idempotencyKey` reuse across different `kind`s must still throw inside the lock; same `kind` returns original event without appending.
- `readChannelEvents` with no pagination options preserves full read-all compatibility.
