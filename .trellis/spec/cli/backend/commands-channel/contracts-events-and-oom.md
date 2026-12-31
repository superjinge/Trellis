# `trellis channel` — Events, Idempotency & Worker OOM Guard

## Event Payload Contracts (`events.jsonl`)

Base fields on every event: `seq: number` (monotonic ≥ 1), `ts: string` (ISO 8601), `by: string` (`"main"`, `"<worker-name>"`, `"supervisor:<worker>"`, or `"cli:<command>"`), `kind: ChannelEventKind`:

```ts
type ChannelEventKind = "create" | "join" | "leave" | "message" | "thread" | "context" | "channel"
  | "spawned" | "killed" | "respawned" | "progress" | "done" | "error" | "waiting" | "awake"
  | "undeliverable" | "interrupt_requested" | "turn_started" | "turn_finished" | "interrupted"
  | "supervisor_warning";
```

| Kind | Required (beyond base) | Optional | Producer |
|------|------------------------|----------|----------|
| `create` | `cwd`, `scope: "project"\|"global"`, `type: "chat"\|"forum"` | `task`, `project`, `labels`, `description`, `context: ContextEntry[]`, `ephemeral: true`, `origin: "cli"`, `meta` | CLI |
| `spawned` | `as`, `provider: "claude"\|"codex"`, `pid: number` | `agent`, `files`, `manifests`, `inboxPolicy: "explicitOnly"\|"broadcastAndExplicit"` | supervisor / core |
| `message` | `text` | `to: string \| string[]` | any |
| `thread` | `action: ThreadAction`, `thread` | `title`, `text`, `description`, `status`, `labels`, `assignees`, `summary`, `context`, `newThread` | CLI / agents |
| `context` | `target: "channel"\|"thread"`, `action: "add"\|"delete"`, `context` | `thread` (if `target="thread"`) | CLI / agents |
| `channel` | `action: "title"` | `title: string \| null` | CLI / agents |
| `progress` | `detail: object` | — | adapter |
| `done` | — | `duration_ms`, `total_cost_usd`, `num_turns`, `synthesized: true`, `exit_code` | adapter / supervisor |
| `error` | `message` | `detail`, `provider`, `synthesized: true`, `exit_code`, `exit_signal` | supervisor / adapter |
| `killed` | `reason: "explicit-kill"\|"timeout"\|"crash"\|"idle-timeout"`, `signal` | `timeout_ms`, `idle_timeout_ms`, `worker` | supervisor / `cli:kill` |
| `supervisor_warning` | `worker`, `reason: "approaching_timeout"`, `timeout_ms`, `remaining_ms` | — | supervisor |
| `respawned` | (reserved) | — | future |
| `undeliverable` | `targetWorker`, `messageSeq`, `reason: "worker-terminal"\|"worker-unknown"` | — | core `sendMessage` |
| `interrupt_requested` | `worker` | `turnId`, `reason: "user"\|"system"\|"timeout"\|"superseded"`, `message` | core |
| `turn_started` | `worker`, `inputSeq` | `turnId` | adapter / supervisor |
| `turn_finished` | `worker` | `inputSeq`, `turnId`, `outcome: "done"\|"error"\|"aborted"` | adapter / supervisor |
| `interrupted` | `worker`, `method: "provider"\|"stdin"\|"signal"\|"none"`, `outcome: "interrupted"\|"queued"\|"unsupported"\|"no-active-turn"\|"failed"` | `turnId`, `reason`, `message` | core / supervisor |

### Worker Lifecycle, Inbox & Delivery (`@mindfoldhq/trellis-core`)

- `reduceWorkerRegistry(events, channel?)` is the SOT projection (durable events only; never pid files or cursors; `pendingMessageCount` counts deliverable messages with `seq > latest turn_started.inputSeq`). Terminal workers absorb late events except `spawned` (respawn resets `consumedInputSeq = max(0, ev.seq - 1)`; fresh keeps `0`) and `killed` refining `error` (preserves `error`). `interrupted` keeps `mid-turn` on `outcome: "failed" | "unsupported" | "queued"`.
- Parity with `trellis-hud` `ChannelReader` is enforced by `contracts/golden/channel-worker-v1.json` (incl. >2 MiB prefix control preservation & symlink-normalized `projectKey(for:)`).
- Pid files feed `probeWorkerRuntime` / `reconcileWorkerLiveness` only (dry-run by default; flags missing `.pid` w/o `.reservation` and dead `.worker-pid`). `resolveExistingChannelRef` never mutates `TRELLIS_CHANNEL_PROJECT`. `renameThread` validates under lock via `appendEventWithGuard`.
- Supervisor `ShutdownController` splits `activeTurnCompleted` from `processTerminalEmitted` (only set in `finalizeOnExit`; `done` iff `code === 0 && signal === null`). `TurnTracker` tracks monotonic `generation` + bounded aborted `turnId`s (64). `runInboxWatcher` logs durable `error` (`readiness-timeout`) before advancing cursor on timeout.
- `inboxPolicy` (`kind:"message"` only): `explicitOnly` (default, incl. legacy `spawned` omitting field) vs `broadcastAndExplicit`. `matchesInboxPolicy` is shared by reducer and supervisor inbox.
- `sendMessage` `--delivery-mode`: `appendOnly` (default), `requireKnownWorker`, `requireRunningWorker`. Strict modes append `message` first, then `undeliverable` for each failing target (never for broadcasts).
- Interrupt is first-class (never a magic tag): `requestInterrupt` appends `interrupt_requested`; `interruptWorker(input, runtime)` appends `interrupt_requested`, invokes `WorkerRuntime`, then appends `interrupted` (`trellis channel interrupt`).
- `readWorkerInbox(input)`: composes `resolveChannelRef`, `readChannelEvents`, `reduceWorkerRegistry`, `matchesInboxPolicy`; `limit` is non-negative int applied post-filter (`0` → `[]`), `afterSeq` exclusive, `cursor === seq`.
- `watchWorkerInbox(input)`: outer `async` call validates eagerly and snapshots `lastSeq` before returning `AsyncGenerator<WorkerInboxMessage>`. Ends on terminal event (`killed`, synthesized `done`, supervisor/synthesized `error`) without crossing same-id respawn (re-resolve via `watchWorkers`). `fromStart`/`sinceSeq` clamp to generation floor (latest terminal before current `spawned`). Cancel via `AbortSignal` only (no `timeoutMs`). Errors throw `WorkerInboxError` (`WORKER_INBOX_WORKER_NOT_FOUND` | `WORKER_INBOX_WORKER_TERMINAL`). `packages/cli/src/commands/channel/supervisor/inbox.ts` remains CLI-local.

---

## Core Channel Durable Idempotency

- Add `idempotencyKey?: string` explicitly on persisting mutating options (never on a broad shared base unless every consumer persists & tests it).
- Scoped per resolved channel log. `appendEvent` validates key, locks channel, scans durable JSONL only when keyed, and returns existing same-kind event (original `seq`/`ts`) without appending or advancing `seq`. Never use process-local `Map`/`Set` caches (lost on restart).
- Unkeyed calls remain append-only. Empty/whitespace key throws `"idempotencyKey must be a non-empty string"`. Same key with a different `kind` throws cross-kind reuse error naming existing kind.
- `sendMessage` strict replays classify from persisted `event.to` (ignoring retry `opts.to` drift); derived `undeliverable` keys use `` `${idempotencyKey}:undeliverable:${targetWorker}` ``.
- Tests: keyed replay for `sendMessage`, `postThread`, direct `appendEvent`; unkeyed stays distinct; empty/whitespace & cross-kind reject; strict replay skips duplicate `undeliverable` and ignores target drift.

---

## Worker OOM Guard (CLI-Owned)

Core projects `WorkerState.idleSince` only; CLI owns budget, pid verification, cleanup, and supervisor timers.

```ts
type WorkerGuardConfig = {
  idleTimeoutMs: number;  // default 300_000 (5m); 0 disables idle cleanup
  maxLiveWorkers: number; // default 6; 0 disables spawn budget
};
```

- **Precedence**: CLI flags (`--idle-timeout`, `--max-live-workers`) → env (`TRELLIS_CHANNEL_WORKER_IDLE_TIMEOUT`, `TRELLIS_CHANNEL_MAX_LIVE_WORKERS`) → `.trellis/config.yaml` (`channel.worker_guard.{idle_timeout,max_live_workers}`) → defaults (`5m`, `6`). `0` disables per guard; invalid duration or negative/non-int max rejected.
- **Locking & counting**: per project bucket. Scan, idle cleanup, `<worker>.reservation` write, fork, and parent pid write run under `<projectBucket>/.worker-guard.lock` (per-worker spawnlock inside). Live count includes non-terminal workers with live pids plus `<worker>.reservation` (`lifecycle:"starting"`).
- **Idle eligibility**: only `activity === "idle"` with `idleSince` set (`spawned` sets, `turn_started` clears, `turn_finished`/`interrupted` restore, terminal clears). Never auto-kills mid-turn; no default hard TTL (`--timeout` stays opt-in).
- **Ownership check**: auto-cleanup signals ONLY pids whose cmdline verifies as `channel __supervisor <exact-channel> <exact-worker>`. Unverified live pids still count as blockers, never auto-killed.
- **Shutdown reason**: cleanup writes one-shot `<worker>.shutdown-reason` (`idle-timeout`) before `SIGTERM`; supervisor consumes it and emits `killed{reason:"idle-timeout", idle_timeout_ms:N}` (no sidecar → `explicit-kill`). Supervisor self-timer starts after durable `spawned`, pauses on `turn_started`, resets on idle enter.
- **Over budget**: if live count `>= maxLiveWorkers` after cleanup, reject `spawn` with live worker list, `trellis channel kill` hints, and override hint.
- **Tests**: reducer `idleSince` lifecycle; precedence/defaults/`0`-disable/budget reject/cleanup/reservations/cmdline verify; supervisor post-`spawned` timer, mid-turn pause, `idle-timeout` emit, sidecar cleanup.
