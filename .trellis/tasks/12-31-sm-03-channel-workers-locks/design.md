# Campaign 3 Technical Design — Channel Worker Lifecycle, Supervisor Integrity & Atomic Locks

> Design vocabulary follows `codebase-design`: **Module**, **Interface**, **Implementation**, **Depth**, **Seam**, **Adapter**, **Leverage**, **Locality**, **Deletion Test**.

---

## Dependency Category & Seam Discipline (`DEEPENING.md`)

- `worker-state.ts`, `thread-state.ts`, `ChannelReader.swift` reducers: **In-process** pure **Modules** verified by `contracts/golden/channel-worker-v1.json`.
- `lock.ts`: **Local-substitutable** (real filesystem temp dirs with concurrent workers/subprocesses).
- `supervisor/*`, `kill.ts`, `rm.ts`, `run.ts`: thin process-orchestration **Adapters** crossing the pure event-log **Seam**.

---

## Key Designs

### 1. Single Atomic Advisory Lock (`packages/core/src/channel/internal/store/lock.ts`)
- **Implementation**:
  - Write `${pid}` (or JSON `{pid, startedAt}`) to a unique sibling temp file `${lockFile}.${process.pid}.${nonce}.tmp`, `fsync` if feasible, then atomically `fs.linkSync(tmp, lockFile)` and unlink `tmp`. Because the target path never exists with 0 bytes, a concurrent `checkAndStealStale` can **never** observe an empty file and steal a live lock.
  - Fallback check for `EEXIST` inspects `holderPid`; `pidAlive(pid)` returns `true` on `err.code === "EPERM"` (process exists, owned by another user) and `false` only on `ESRCH`.
  - Keep `acquireLock`, `releaseLock`, `withLock` exports intact.
- **Reuse**:
  - `packages/cli/src/commands/channel/store/lock.ts` re-exports/delegates to `@mindfoldhq/trellis-core` (or shared helper path).
  - `packages/cli/src/utils/ablation-store.ts` replaces its copy of `acquireProjectLock` / `pidAlive` with the shared helper.
- **Sketch-2 Comparison**:
  - *Chosen*: Single atomic `temp + linkSync` helper inside `packages/core` reused by both CLI channel and ablation stores. Maximizes **Locality** ("fix once, fixed everywhere") and deletes 2 redundant copies.
  - *Rejected*: Patching all 3 files independently — leaves future drift guaranteed.

### 2. Multi-Turn Supervisor Terminal Synthesis (`supervisor/{shutdown,stdout,turns,inbox,warning}.ts`)
- Replace the single sticky `terminalEmitted: boolean` with distinct per-turn vs process-exit semantics:
  - `lastTurnTerminalSeq` / `activeTurnCompleted` tracks whether the **current** turn emitted `done`/`error`.
  - `processExitSynthesized` guards **only** `finalizeOnExit` + `killedPromise` (never set by a normal Turn-1 `done`).
  - Wait for `turn_finished` / next `turn_started` to clear per-turn warning flag so Turn 2+ timeout warnings work cleanly.
- Tag each `TurnTracker` entry with `turnId`; ignore stale trailing completions whose `turnId` (when available) or turn generation does not match the active top turn.
- On 60s `!adapter.isReady` inbox timeout, emit a durable `undeliverable` or `error` event (do not silently advance `.inbox-cursor` and lose the message).

### 3. Cross-Language Worker & Thread Reducer Parity (`worker-state.ts` + `ChannelReader.swift` + `channel-worker-v1.json`)
- **Terminal-state absorption**: Once `w.terminal === true`, ignore `turn_started`, `turn_finished`, `interrupted`, `interrupt_requested`, and non-synthesized `done`/`error`; only an explicit `spawned` event restarts the worker lifecycle.
- **Respawn reset**: On `spawned`, reset `consumedInputSeq = ev.seq - 1` (or `0` when fresh) and clear `activeTurnId`/`idleSince`/`error`/`exitCode`/`signal`/`reason` so prior-life message seqs never hide new inbox messages.
- **`interrupted.outcome`**: Only clear `activity = "idle"` when `outcome` is absent or indicates interruption took effect (`"interrupted"` / `"aborted"` / `"ok"`); leave `"mid-turn"` when `outcome` is `"failed" | "unsupported" | "queued"`.
- **Swift >2 MiB log preservation (`ChannelReader.swift`)**: When a log exceeds 2 MiB, stream/scan lines incrementally for lightweight state-building control events (`create`, `channel`, `spawned`, `killed`, `done`, `error`, `thread` `opened`/`rename`) while capping retained **message** payloads to the tail 2 MiB — preventing live workers from disappearing and keeping `inboxPolicy` accurate.
- **Symlink-normalized `projectKey(for:)`**: Call `resolvingSymlinksInPath()` inside `ChannelReader.projectKey(for:)` to match Node's realpath resolution.
- **Locked `renameThread`**: Move collision check inside the `appendEvent` critical section (via optional validator callback under lock) so concurrent renames cannot silently merge two threads.

### 4. Side-Effect-Free SDK (`packages/core/src/channel/internal/store/paths.ts`)
- Remove all 4 `process.env.TRELLIS_CHANNEL_PROJECT = ...` assignments inside `resolveExistingChannelRef`.
- Return the resolved `ChannelRef` directly; audit callers in `packages/cli/src/commands/channel/` to ensure they pass `ref.project` / `ref.scope` explicitly rather than relying on hidden env mutation.

### 5. `channelKill` / `channelRm` / `channelRun` / `reconcileWorkerLiveness` / `spawnWorker`
- `kill.ts`: Dead-supervisor fallback writes `by: "supervisor:<worker>"` and `synthesized: true` so `reduceWorkerRegistry` marks the worker terminal (`error`).
- `rm.ts` & `api/create.ts`: Read and terminate `.worker-pid` alongside `.pid` (with bounded grace before `SIGKILL`).
- `run.ts`: Open watcher *before* calling `sendMessage` (recording start seq) and include `supervisor:<worker>` in event filter.
- `api/workers.ts`: Treat missing `.pid` or dead `.worker-pid` (when observed) as degraded/unhealthy in `reconcileWorkerLiveness`.
- `api/spawn.ts`: Acquire worker lock around existence check + `runtime.start()` + `appendEvent("spawned")` and terminate started handle on append failure.

## Testing Strategy
- Gate 0: Run GitNexus `impact` on `lock.ts`, `reduceWorkerRegistry`, `resolveExistingChannelRef`, `createShutdownController`, and `applyParseResult` before editing.
- Lock race test + `EPERM` mock test; Turn-1 `done` → Turn-2 crash test; `resolveExistingChannelRef` env purity test; `channel-worker-v1.json` executed identically in Vitest & `GoldenContractTests.swift`.
