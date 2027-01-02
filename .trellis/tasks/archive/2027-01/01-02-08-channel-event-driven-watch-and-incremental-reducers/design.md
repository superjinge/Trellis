# Design — `08-channel-event-driven-watch-and-incremental-reducers`

- **Owning Modules & Locality**: `packages/core/src/channel/internal/store/{watch,thread-state,worker-state,channel-metadata}.ts` + `packages/core/src/channel/api/**` + `index.ts`.
- **Depth & Deletion Test**: Exports one high-**Leverage** `summarizeChannelHeadTail` helper at the `@mindfoldhq/trellis-core/channel` **Seam** so CLI `channel list` (`11`) and any SDK consumer stop re-implementing `events.jsonl` summary parsing.

## Technical Approach

1. **Persistent-FD `watchEvents`**:
   - Maintain `{ fh, ino, byteOffset, carry, decoder }`.
   - On `fs.watch` event (filtered to `events.jsonl` when filename provided): `fh.stat()` vs `path.stat()` (reopen only on `ino` mismatch or `ENOENT`). Read delta directly from `fh` at `byteOffset`.
   - Zero `setInterval` while `watcher !== null`; attach fallback interval only inside `catch` / `watcher.on("error")`.
2. **`O(N + W)` `reduceWorkerRegistry`**:
   - During the first event loop, push each `message` event (or lightweight `{ seq, to }` record) into `messages: MessageMeta[]` (strictly ascending `seq`).
   - After the loop, for each non-terminal worker `w`, binary-search the first index where `messages[i].seq > w.consumedInputSeq` and count matching `inboxPolicy` entries — OR maintain per-worker incremental counters directly when `inboxPolicy` is finalized (`broadcast` vs explicit `to` map), giving true `O(N + W)` worst case even when 100% of events are messages!
3. **`summarizeChannelHeadTail`**:
   - Pull `{ first, tail, lastSeq, fileBytes }` from `readChannelHeadAndTailEvents`.
   - Compute `totalEvents` (exact `lastSeq` when contiguous, or line-count from `events.jsonl` byte scan? Check spec: if `totalEvents` tracks line count, fast-count `0x0a` bytes in raw 256 KB chunks only if needed — `memchr` rate >4 GB/s gives ~0.1 ms on 1 MB!). Check for `"kind":"channel"` raw bytes only when `fileBytes` exceeds head+tail so latest `title` is exact with zero missed updates.
