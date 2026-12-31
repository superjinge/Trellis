# `trellis channel` — Events, Idempotency & Worker OOM Guard

## 3. Contracts

### Event payload contracts (events.jsonl)

All events carry: `seq: number` (monotonic ≥ 1), `ts: string` (ISO 8601),
`by: string` (author identity), `kind: ChannelEventKind`. Any extra fields
are kind-specific.

```ts
type ChannelEventKind = "create" | "join" | "leave" | "message" | "thread" | "context" | "channel" | "spawned"
  | "killed" | "respawned" | "progress" | "done" | "error" | "waiting" | "awake"
  | "undeliverable" | "interrupt_requested" | "turn_started" | "turn_finished" | "interrupted"
  | "supervisor_warning";
```

| Kind | Required (beyond base) | Optional | Producer |
|------|------------------------|----------|----------|
| `create` | `cwd: string`, `scope: "project"\|"global"`, `type: "chat"\|"forum"` | `task: string`, `project: string`, `labels: string[]`, `description: string`, `context: ContextEntry[]`, `ephemeral: true`, `origin: "cli"`, `meta: object` | CLI |
| `spawned` | `as: string`, `provider: "claude"\|"codex"`, `pid: number` | `agent: string`, `files: string[]`, `manifests: string[]`, `inboxPolicy: "explicitOnly"\|"broadcastAndExplicit"` | supervisor / core `spawnWorker` |
| `message` | `text: string` | `to: string \| string[]` | any |
| `thread` | `action: ThreadAction`, `thread: string` | `title`, `text`, `description`, `status`, `labels`, `assignees`, `summary`, `context`, `newThread` | CLI / agents |
| `context` | `target: "channel"\|"thread"`, `action: "add"\|"delete"`, `context: ContextEntry[]` | `thread` when `target="thread"` | CLI / agents |
| `channel` | `action: "title"` | `title: string \| null` | CLI / agents |
| `progress` | `detail: object` (free-form) | — | adapter |
| `done` | — | `duration_ms: number`, `total_cost_usd: number`, `num_turns: number`, `synthesized: true`, `exit_code: number` | adapter (real) / supervisor (synthesised) |
| `error` | `message: string` | `detail: object`, `provider: string`, `synthesized: true`, `exit_code`, `exit_signal` | supervisor / adapter |
| `killed` | `reason: "explicit-kill"\|"timeout"\|"crash"\|"idle-timeout"`, `signal: NodeJS.Signals` | `timeout_ms: number` (if reason="timeout"), `idle_timeout_ms: number` (if reason="idle-timeout"), `worker: string` | supervisor / cli:kill |
| `supervisor_warning` | `worker: string`, `reason: "approaching_timeout"`, `timeout_ms: number`, `remaining_ms: number` | — | supervisor |
| `respawned` | (reserved, no fields yet) | — | (future) |
| `undeliverable` | `targetWorker: string`, `messageSeq: number`, `reason: "worker-terminal"\|"worker-unknown"` | — | core `sendMessage` (strict delivery modes only) |
| `interrupt_requested` | `worker: string` | `turnId: string`, `reason: "user"\|"system"\|"timeout"\|"superseded"`, `message: string` | core `requestInterrupt` / `interruptWorker` |
| `turn_started` | `worker: string`, `inputSeq: number` | `turnId: string` | adapter / supervisor |
| `turn_finished` | `worker: string` | `inputSeq: number`, `turnId: string`, `outcome: "done"\|"error"\|"aborted"` | adapter / supervisor |
| `interrupted` | `worker: string`, `method: "provider"\|"stdin"\|"signal"\|"none"`, `outcome: "interrupted"\|"queued"\|"unsupported"\|"no-active-turn"\|"failed"` | `turnId: string`, `reason`, `message: string` | core `interruptWorker` / CLI supervisor |

**Author identity (`by`) shape**: `"main"`, `"<worker-name>"`, `"supervisor:<worker>"`, or `"cli:<command>"` (e.g. `cli:kill`).

**Worker lifecycle / inbox / delivery contracts** (owned by `@mindfoldhq/trellis-core`):

- `reduceWorkerRegistry(events, channel?)` is the SOT worker projection. Worker
  lifecycle (`starting`/`running`/`done`/`error`/`killed`/`crashed`) and turn
  activity (`idle`/`mid-turn`) are projected purely from durable events — never
  from pid files or inbox cursors. `pendingMessageCount` counts deliverable
  `message` events with seq greater than the latest consumed
  `turn_started.inputSeq`. Pid files feed `probeWorkerRuntime` /
  `reconcileWorkerLiveness` only; `reconcileWorkerLiveness` performs no durable
  writes unless `appendTerminalEvents: true`.
- Inbox policy applies to `kind:"message"` only. `explicitOnly` (default)
  consumes only messages whose `to` targets the worker; `broadcastAndExplicit`
  also consumes broadcasts. Old `spawned` events without `inboxPolicy` project
  as `explicitOnly`. `matchesInboxPolicy` is the shared SOT used by the worker
  reducer and the supervisor inbox watcher.
- `sendMessage` delivery modes: `appendOnly` (default — append-only / pre-spawn
  backlog compatible), `requireKnownWorker`, `requireRunningWorker`. Strict modes
  append the `message` event first, then append `undeliverable` for targeted
  workers failing the selected condition. Broadcast messages never produce
  `undeliverable`. CLI exposes this through `trellis channel send
  --delivery-mode <mode>`.
- Interrupt is a first-class API, not a magic tag. `requestInterrupt` appends
  `interrupt_requested` only; `interruptWorker(input, runtime)` appends
  `interrupt_requested`, calls the injected `WorkerRuntime`, then appends
  `interrupted` with `method` / `outcome`. CLI exposes this through
  `trellis channel interrupt`; message tags are not an interrupt path.
- Worker inbox read/watch is owned by core. `readWorkerInbox(input)` returns
  the matching `message` events for a worker by composing
  `resolveChannelRef`, `readChannelEvents`, `reduceWorkerRegistry`, and
  `matchesInboxPolicy`; `limit` is a non-negative integer applied after
  inbox filtering (`0` returns `[]`), `afterSeq` is exclusive, and `cursor`
  on each returned message equals the message `seq`.
  `watchWorkerInbox(input)` is an `async` function returning an
  `AsyncGenerator<WorkerInboxMessage>` — upfront validation and a
  `lastSeq` snapshot happen on the outer call so unknown / terminal worker
  errors are eager and the watch is not racy against later appends.
  The generator ends when a terminal event (`killed`, synthesized `done`,
  or supervisor / synthesized `error`) for the watched worker arrives, and
  does NOT cross a same-id respawn — to watch a future respawn, callers
  re-resolve via `watchWorkers` first. `fromStart` / explicit `sinceSeq`
  are clamped to the current worker generation floor (the latest terminal
  event before the current `spawned`) so old-generation messages do not
  replay while post-terminal / pre-spawn backlog remains consumable.
  Cancellation is only via `AbortSignal`; core does not provide `timeoutMs`.
  Stable error type
  `WorkerInboxError` carries `code`, `channel`, `workerId`; codes are
  `WORKER_INBOX_WORKER_NOT_FOUND` and `WORKER_INBOX_WORKER_TERMINAL`. Core
  reasons only from the durable event log; it does not claim OS process
  liveness and does not persist cursor state. CLI supervisor inbox
  consolidation (`packages/cli/src/commands/channel/supervisor/inbox.ts`)
  is intentionally deferred — adapter readiness, stdin encoding, turn
  queueing, interrupt compatibility, and `<worker>.inbox-cursor` remain
  CLI-local concerns.

### Core channel durable idempotency

#### 1. Scope / Trigger

- Trigger: `@mindfoldhq/trellis-core` mutation APIs need replay safety for
  daemon/API callers that may retry a logical command after a crash or lost
  receipt.
- This is an event-log storage contract: the physical `events.jsonl` append
  and seq allocation boundary must decide whether a keyed write is new or a
  replay.
- Scope: core channel mutation APIs and the append primitive. CLI flags and
  worker lifecycle behavior are not part of this contract.

#### 2. Signatures

```ts
interface BaseChannelEvent {
  seq: number;
  ts: string;
  kind: ChannelEventKind;
  by: string;
  idempotencyKey?: string;
}

interface SendMessageOptions {
  idempotencyKey?: string;
  text: string;
  to?: string | string[];
}

interface PostThreadOptions {
  idempotencyKey?: string;
  action: ThreadAction;
  thread: string;
}

appendEvent(
  name: string,
  partial: Omit<ChannelEvent, "seq" | "ts">,
  project?: string,
): Promise<ChannelEvent>;
```

`idempotencyKey` is explicit on the public mutation options that persist it.
Do not add it to a shared mutation option type unless every inheriting mutation
API writes the key and has replay tests.

#### 3. Contracts

- Idempotency is scoped to one resolved channel event log. The same key in a
  different channel is independent.
- `appendEvent` validates the key, enters the channel lock, reads the durable
  event log when a key is present, and returns an existing same-kind event
  without appending.
- Calls without `idempotencyKey` preserve append-only behavior.
- Returned replay events keep their original `seq` and `ts`; callers must use
  that returned event as the authoritative receipt.
- `sendMessage` strict delivery modes still append the message event first.
  Replays classify delivery from the returned persistent event (`event.to`),
  not from the retry payload (`opts.to`).
  When the message call has an idempotency key, generated `undeliverable`
  side-effect events use deterministic derived keys:
  `` `${idempotencyKey}:undeliverable:${targetWorker}` ``.

#### 4. Validation & Error Matrix

| Condition | Behavior |
|-----------|----------|
| `idempotencyKey` omitted | Append a new event exactly as before. |
| `idempotencyKey` is `""` or whitespace-only | Throw `idempotencyKey must be a non-empty string`. |
| Same channel/key/kind already exists | Return the existing event; do not append or advance seq. |
| Same channel/key exists with another kind | Throw a cross-kind reuse error naming the existing kind. |
| Same key used in another channel | Treat as independent; append according to that channel's log. |
| `sendMessage` strict replay for same failed target | Return original message and do not duplicate `undeliverable`. |
| `sendMessage` strict replay with different retry `to` | Ignore retry target drift; classify only the persisted message `to`. |

#### 5. Good/Base/Bad Cases

- Good: a daemon retries `sendMessage({ idempotencyKey: "cmd-123" })` after
  restart; core reads JSONL, returns the original `message` event, and the
  caller commits the original `seq`.
- Base: a normal CLI/user `sendMessage` does not pass a key; each call appends
  a distinct `message`.
- Bad: a caller uses key `cmd-123` for a `message` and later for a `thread`
  event in the same channel; core rejects the second write.

#### 6. Tests Required

- Unit: duplicate keyed `sendMessage` returns original `seq` / `ts` and only
  one `message` event exists.
- Unit: duplicate keyed `postThread` returns original `seq` / `ts` and only
  one `thread` event exists.
- Unit: unkeyed calls still append distinct events.
- Unit: empty / whitespace-only keys reject.
- Unit: cross-kind key reuse rejects.
- Unit: strict delivery replay does not duplicate `undeliverable` events.
- Unit: strict delivery replay with target drift does not append side effects
  for targets absent from the original persisted message.
- Unit: direct `appendEvent` keyed replay returns the persisted event.

#### 7. Wrong vs Correct

**Wrong** (process-local idempotency only; restart loses the key):

```ts
if (seenKeys.has(key)) return seenKeys.get(key);
const event = await appendEvent(channel, partial);
seenKeys.set(key, event);
return event;
```

**Correct** (the event log is the source of truth):

```ts
return withLock(lockPath(channel), async () => {
  const existing = findByIdempotencyKey(eventsPath(channel), key);
  if (existing) return existing;
  return appendJsonlWithNextSeq(channel, partial);
});
```

### Worker OOM guard

CLI-owned safeguard against unbounded resident-worker accumulation.

#### 1. Scope / Trigger

- Trigger: `spawn` now enforces process-lifecycle limits before forking a
  long-lived worker supervisor.
- This is infra code: it reads config/env, scans durable event state plus
  worker sidecars, verifies OS pids, signals supervisors, and writes terminal
  channel events through the normal shutdown path.
- Boundary: core only projects `WorkerState.idleSince`; CLI owns budget
  enforcement, pid verification, idle cleanup, and supervisor idle timers.

#### 2. Signatures

```ts
type WorkerGuardConfig = {
  idleTimeoutMs: number;    // default 300_000; 0 disables idle cleanup
  maxLiveWorkers: number;   // default 6; 0 disables spawn budget
};
```

CLI additions:

```
trellis channel spawn <name>
  --idle-timeout <duration>  # "5m" default; "0" disables idle cleanup
  --max-live-workers <n>     # 6 default; 0 disables live-worker budget
```

Config:

```yaml
channel:
  worker_guard:
    idle_timeout: 5m
    max_live_workers: 6
```

Env:

```
TRELLIS_CHANNEL_WORKER_IDLE_TIMEOUT=5m
TRELLIS_CHANNEL_MAX_LIVE_WORKERS=6
```

#### 3. Contracts

- Configuration precedence is CLI flag → env → `.trellis/config.yaml` →
  built-in default. `0` disables the corresponding guard at every layer.
- The live-worker budget is per project bucket. `spawn` scans every channel
  in that bucket and counts non-terminal workers with live pids. It also
  counts `<worker>.reservation` sidecars as `lifecycle:"starting"` live
  workers until the supervisor appends `spawned`.
- The budget scan, expired-idle cleanup, reservation write, supervisor fork,
  and parent pid-file write run under `<projectBucket>/.worker-guard.lock`.
  The per-worker spawn lock is still used inside that project lock.
- A worker becomes idle-cleanup eligible only when projected as
  `activity:"idle"` and `idleSince` is present. `turn_started` clears
  `idleSince`; `turn_finished` and `interrupted` set it. Mid-turn workers and
  workers without `idleSince` are never killed by the idle guard.
- Automatic cleanup may only signal a pid whose command line verifies as
  `channel __supervisor <exact-channel> <exact-worker>`. Alive but unverified
  pids remain counted in the overflow list and are not auto-killed.
- Spawn-time idle cleanup writes a one-shot `<worker>.shutdown-reason` sidecar
  with `idle-timeout` before sending `SIGTERM`. The supervisor consumes that
  sidecar and emits the single terminal event:
  `killed{reason:"idle-timeout", idle_timeout_ms:N}`.
- Each supervisor also schedules its own idle timer after `spawned` is
  durable. The timer pauses on `turn_started`, resets on idle enter, and calls
  `shutdown.request("SIGTERM", "idle-timeout")` after continuous idle expiry.
- There is no default hard TTL. Explicit `--timeout` keeps its existing
  opt-in hard cutoff behavior and is independent from idle cleanup.

#### 4. Validation & Error Matrix

| Condition | Behavior |
|-----------|----------|
| `--idle-timeout` invalid duration | commander rejects using the existing duration parser |
| `--max-live-workers <n>` is negative / non-integer | commander rejects with an argument error |
| `idle_timeout: 0` or `TRELLIS_CHANNEL_WORKER_IDLE_TIMEOUT=0` | idle cleanup disabled; workers are still counted for budget unless budget is also disabled |
| `max_live_workers: 0` or `TRELLIS_CHANNEL_MAX_LIVE_WORKERS=0` | budget check disabled; supervisor idle self-termination still works if TTL > 0 |
| Live count after expired-idle cleanup is `>= maxLiveWorkers` | reject `spawn` with live worker list, `trellis channel kill` hints, and override hint |
| Idle worker pid is live but command line is unverified | count it; do not auto-signal it |
| Worker is running a turn when idle TTL expires | do nothing until it returns to idle |
| Supervisor receives external SIGTERM with `shutdown-reason=idle-timeout` | append `killed` with `reason:"idle-timeout"` and `idle_timeout_ms` |
| Supervisor receives SIGTERM without sidecar | append `killed` with `reason:"explicit-kill"` |

#### 5. Good/Base/Bad Cases

- Good: six resident idle workers exist, three are past `idle_timeout`; a
  seventh `spawn` cleans the expired workers and proceeds.
- Base: six live workers are all active or not expired; a seventh `spawn`
  rejects and prints the live workers plus kill hints.
- Bad: a stale pid file points at an unrelated process; the guard counts it
  as a live blocker but does not signal that process.

#### 6. Tests Required

- Core reducer: `spawned` initializes `idleSince`, `turn_started` clears it,
  `turn_finished` / `interrupted` restore it, and terminal events clear it.
- CLI guard: config/env/flag precedence, default `5m` / `6`, disable via `0`,
  budget rejection, idle cleanup, reservation counting, and exact pid-command
  verification.
- Supervisor: idle timer starts only after durable `spawned`, pauses mid-turn,
  emits `idle-timeout` through the normal shutdown controller, and cleans pid /
  reservation / shutdown-reason sidecars.

#### 7. Wrong vs Correct

**Wrong** (hard-kills arbitrary idle-looking pids):

```ts
if (Date.now() - Date.parse(worker.lastSeen) > ttl) {
  process.kill(worker.pid, "SIGTERM");
}
```

**Correct** (uses projected idle state plus verified supervisor ownership):

```ts
if (
  worker.activity === "idle" &&
  worker.idleSince &&
  isExpired(worker.idleSince, ttl) &&
  worker.supervisorVerified
) {
  writeShutdownReason(worker, "idle-timeout");
  process.kill(worker.pid, "SIGTERM");
}
```
