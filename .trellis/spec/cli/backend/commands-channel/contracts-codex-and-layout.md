# `trellis channel` — Codex Progress Stream, Storage Layout & Env Wiring

### Codex progress stream metadata

#### 1. Scope / Trigger

- Trigger: `packages/cli/src/commands/channel/adapters/codex.ts` converts
  Codex `app-server` JSON-RPC notifications into channel `progress` events.
- This is a cross-layer event contract: the worker adapter writes
  `events.jsonl`, `messages --raw` exposes the payload, and downstream UI/SDK
  consumers replay streamed text from the same fields.
- Codex can emit more than one `agentMessage` stream in a turn. Treating all
  `item/agentMessage/delta` payloads as one untyped `text_delta` stream makes
  interleaved commentary/final-output tokens unrecoverable.

#### 2. Signatures

```ts
type CodexProgressDeltaDetail = {
  kind: "output" | "commentary" | "reasoning";
  text_delta: string;          // backward-compatible streamed token/chunk
  stream_id?: string;          // Codex params.itemId when present
  phase?: string;              // Codex item.phase when known
};

type CodexItemMeta = {
  type?: string;               // item.type from item/started or item/completed
  phase?: string;              // item.phase from item/started or item/completed
};
```

Adapter state:

```ts
interface CodexCtx {
  pending: Map<number, "initialize" | "thread/start" | "turn/start" | "other">;
  items: Map<string, CodexItemMeta>;
  threadId?: string;
  nextId: number;
}
```

#### 3. Contracts

| Codex input | Required adapter behavior |
|-------------|---------------------------|
| `item/started` with `item.id` | Store `item.id -> {type, phase}` in `ctx.items`; do not emit an event for plain `agentMessage`, `reasoning`, `plan`, or prompt scaffolding items. |
| `item/completed` with `item.id` | Refresh `ctx.items` before projecting completed events, so later deltas for the same id still have metadata. |
| `item/agentMessage/delta` with `params.delta` or `params.text` | Emit one `progress` event with `detail.text_delta` unchanged. |
| `item/agentMessage/delta` with `params.itemId` | Add `detail.stream_id = params.itemId`. |
| Known `phase:"commentary"` | Add `detail.kind = "commentary"` and `detail.phase = "commentary"`. |
| Known `phase:"final_answer"` or unknown phase on `agentMessage` | Add `detail.kind = "output"`; add `detail.phase` only when known. |
| Known `type:"reasoning"` | Add `detail.kind = "reasoning"`. |
| Completed `agentMessage` with `phase:"commentary"` | Continue projecting it as `progress.detail.kind = "commentary"` with summarized `text_delta`. |
| Completed `agentMessage` with `phase:"final_answer"` or no phase | Continue projecting it as `kind:"message"`; this remains the canonical completed assistant answer. |

Consumer contract:

- Group streamed Codex deltas by `detail.stream_id` when present.
- Use `detail.kind` for lane routing (`output`, `commentary`, `reasoning`).
- Keep `kind:"message"` as the durable completed assistant answer; streamed
  deltas are activity/progress, not the authoritative final body.

#### 4. Validation & Error Matrix

| Condition | Behavior |
|-----------|----------|
| Delta event has no `delta` and no `text` | Emit no event. |
| Delta event has `itemId` but no remembered metadata | Emit `detail.kind = "output"`, keep `detail.stream_id`, keep `detail.text_delta`. |
| Delta event has inline `params.item` | Record that item metadata before classification. |
| `item.id` is missing or not a string | Do not write to `ctx.items`; continue normal event projection. |
| Unknown `item.type` / unknown `phase` | Do not throw; default streamed delta kind to `output`. |
| Multiple streams interleave in one turn | Do not buffer/reorder globally; preserve event order and make streams separable through `stream_id`. |

#### 5. Good/Base/Bad Cases

- Good: `item/started(agentMessage id=msg_final phase=final_answer)` followed
  by `item/agentMessage/delta(itemId=msg_final)` emits
  `{kind:"output", stream_id:"msg_final", phase:"final_answer", text_delta}`.
- Base: `item/agentMessage/delta(itemId=msg_unknown)` without prior metadata
  emits `{kind:"output", stream_id:"msg_unknown", text_delta}`.
- Bad: two Codex streams write only `{text_delta}`; replay consumers concatenate
  both streams into unreadable text and cannot reconstruct either lane.

#### 6. Tests Required

- Unit: `parseCodexLine` records `item/started` metadata and classifies a
  commentary delta as `detail.kind = "commentary"`.
- Unit: interleaved final/commentary streams produce different
  `detail.stream_id` values and route to `output` vs `commentary`.
- Unit: unknown `itemId` preserves `detail.text_delta` and adds fallback
  `detail.kind = "output"` plus `detail.stream_id`.
- Integration or fixture: recorded Codex trace with interleaved deltas can be
  replayed without consumers treating the whole turn as one mono stream.

#### 7. Wrong vs Correct

**Wrong** (loses stream identity):

```ts
return {
  events: [{ kind: "progress", payload: { detail: { text_delta: delta } } }],
};
```

**Correct** (old field preserved, new fields make streams separable):

```ts
const detail: Record<string, unknown> = { kind, text_delta: delta };
if (itemId) detail.stream_id = itemId;
if (meta?.phase) detail.phase = meta.phase;
return { events: [{ kind: "progress", payload: { detail } }] };
```

**Channel type semantics**:
- `chat` is the default and remains timeline-first.
- `forum` is thread-list-first (a topic area whose threads are individual topics): `messages <channel>` pretty output starts with a reduced thread list unless event filters are set; `messages --raw` always prints one event per JSONL line.
- Legacy event logs with `type:"thread"` / `type:"threads"` are NOT upgraded to `forum`; they project to `chat`, so forum/thread APIs reject them as non-forum channels. New CLI writes and accepts only `forum`; `--type thread` and `--type threads` both throw with a clear "Use '--type forum'" error.
- Pretty output for create/thread events shows `description` and a short `context` summary; raw output remains the full JSONL event.
- `send` always appends `kind:"message"` and never targets a thread.
- `post` appends `kind:"thread"` and is only valid on `type:"forum"` channels.

**Thread action taxonomy**: `opened`, `comment`, `status`, `labels`, `assignees`, `summary`, `processed`, `rename`.

**Channel action taxonomy**: `title`. This is display-title metadata only, not address rename. Channel address remains the storage directory key; a future address rename must be a separate storage operation such as `channel move`.

**Future event attribution model**:

Current v1 events use `by` as a lightweight author alias and `to` as an
optional routing target. Do not grow `by` into a business identity object.
For multi-user products that consume channel events through the future core
API, the next event contract should add:

```ts
type EventOrigin = "cli" | "api" | "worker";

type ChannelEventBase = {
  seq: number;
  ts: string;
  kind: ChannelEventKind;
  by: string;
  to?: string | string[];
  origin?: EventOrigin;
  meta?: Record<string, unknown>;
};
```

- `by` stays a display/filter alias used by `messages --from` and
  `wait --from`; it is not a user table key, org id, or permission claim.
- `to` stays a routing handle for channel workers / agents.
- `origin` records the public write entrypoint: `cli` for
  `trellis channel ...`, `api` for the future channel core/library, and
  `worker` for supervisor / worker runtime writes.
- `meta` is a pass-through JSON object for Trellis runtime details and
  external systems. Trellis persists it, emits it in `--raw`, and may support
  simple path equality filters; it does not validate business semantics.

External products should put tenant, user, project, task, server,
or permission snapshots under their own namespace, for example
`meta.external.authorId`. Trellis must not define `user`, `org`, or
`displayName` schemas in the channel protocol.

The existing create-event optional `origin: "run"` is a legacy mode marker,
not the future write-entrypoint field. When introducing `origin`, move that
mode marker to `meta.trellis.createMode = "run"` or an equivalent
non-conflicting field.

**Context shape**:
```ts
type ContextEntry =
  | { type: "file"; path: string }   // absolute path only
  | { type: "raw"; text: string };
```

Context may appear on the channel create event and on a thread opened event.
Legacy event logs may still contain `linkedContext`; readers normalize it to
`context`, but new writes must not emit `linkedContext`.

**Routing (`to`) semantics**: omitted = broadcast. Workers ONLY consume events with `to` matching their own name (broadcasts are operator/user-facing). CLI filters (`--to <target>`) follow `watchEvents` rules: events with no `to` pass through (broadcast); explicit `to` mismatch rejects.

**Terminal event invariant**: every spawned worker MUST eventually produce exactly one of `done` or supervisor-synthesised fallback. `ShutdownController.markTerminalEmitted()` claims the slot **synchronously before** `await appendEvent({kind: done|error})` to prevent races with `finalizeOnExit`.

### Storage layout contract

```
<root>/                              # TRELLIS_CHANNEL_ROOT ?? ~/.trellis/channels
├── _legacy/                         # reserved bucket (auto-migrated flat channels)
│   └── .bucket
├── _default/                        # reserved bucket name (currently unused)
├── _global/                         # global-scope channels
└── <projectKey(cwd)>/               # one bucket per project
    ├── .bucket                      # marker — distinguishes bucket from legacy channel
    └── <channel-name>/
        ├── events.jsonl             # single source of truth, append-only
        ├── .seq                     # last committed event seq sidecar; repairable from events.jsonl
        ├── <name>.lock              # O_EXCL append-mutex (pid-stamped)
        ├── <worker>.pid             # supervisor pid
        ├── <worker>.worker-pid      # worker child pid
        ├── <worker>.config          # serialized SupervisorConfig JSON
        ├── <worker>.log             # raw worker stdout+stderr
        ├── <worker>.session-id      # claude resume key (persists across cleanup)
        ├── <worker>.thread-id       # codex resume key (persists across cleanup)
        ├── <worker>.inbox-cursor    # last seq forwarded to worker stdin (persists)
        ├── <worker>.shutdown-reason # one-shot external shutdown reason sidecar
        ├── <worker>.reservation     # pre-spawn budget reservation sidecar
        ├── <worker>.spawnlock       # per-worker spawn mutex
        └── .worker-guard.lock       # project-bucket live-worker budget mutex
```

**Bucket discovery rules**:
- Top-level dir is a bucket iff it has `.bucket` file OR name is `_legacy` / `_default` / `_global`
- Any other top-level dir with `events.jsonl` inside is a legacy channel → auto-migrated
- Reserved bucket names: `_legacy`, `_default`, `_global` (never written as projectKey output because projectKey never starts with `_`)

**Cleanup contract** (`cleanup(channel, worker)` in supervisor.ts):
- ALWAYS removes: `pid`, `worker-pid`, `config`, `spawnlock`,
  `shutdown-reason`, `reservation`
- NEVER removes: `log`, `session-id`, `thread-id`, `inbox-cursor`, `events.jsonl`, `.seq`

`channel rm` deletes the entire channel directory; the cleanup contract above
only applies to per-worker supervisor cleanup.

### Env wiring

| Variable | Required? | Default | Used by |
|----------|-----------|---------|---------|
| `TRELLIS_CHANNEL_ROOT` | optional | `~/.trellis/channels` | `channelRoot()` — override storage root |
| `TRELLIS_CHANNEL_PROJECT` | optional | `projectKey(process.cwd())` | `currentProjectKey()` — lock current project bucket |
| `TRELLIS_CHANNEL_AS` | optional | `"main"` | `spawn.ts` — default for `spawnedBy` on `spawned` event (lets workers spawning workers record correct lineage) |
| `TRELLIS_CHANNEL_WORKER_IDLE_TIMEOUT` | optional | `.trellis/config.yaml` then `5m` | worker OOM guard idle-cleanup TTL; duration string, `0` disables |
| `TRELLIS_CHANNEL_MAX_LIVE_WORKERS` | optional | `.trellis/config.yaml` then `6` | worker OOM guard live-worker budget; non-negative integer, `0` disables |
| `TRELLIS_HOOKS` | set to `"0"` by supervisor | n/a | supervised workers — disables trellis hooks inside the worker process (prevents recursive hook injection) |

**Env precedence**:
- `TRELLIS_CHANNEL_PROJECT` set externally → that bucket (advanced)
- `TRELLIS_CHANNEL_PROJECT` not set → derive from `process.cwd()`
- `selectExistingChannelProject(name)` may **mutate `process.env.TRELLIS_CHANNEL_PROJECT`** when falling back to a unique cross-bucket match, so the rest of the CLI invocation lands on the same bucket

---
