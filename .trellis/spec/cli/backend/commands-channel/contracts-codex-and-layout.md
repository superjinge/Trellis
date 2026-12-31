# `trellis channel` — Codex Progress Stream, Storage Layout & Env Wiring

## Codex Progress Stream Metadata

`packages/cli/src/commands/channel/adapters/codex.ts` maps Codex `app-server` JSON-RPC notifications into channel `progress` events so interleaved `agentMessage` streams remain separable downstream (`messages --raw`, UI/SDK replay).

```ts
type CodexProgressDeltaDetail = {
  kind: "output" | "commentary" | "reasoning";
  text_delta: string;  // backward-compatible streamed chunk
  stream_id?: string;  // params.itemId when present
  phase?: string;      // item.phase when known
};
type CodexItemMeta = { type?: string; phase?: string };
interface CodexCtx {
  pending: Map<number, "initialize" | "thread/start" | "turn/start" | "other">;
  items: Map<string, CodexItemMeta>;
  threadId?: string;
  nextId: number;
}
```

### Contracts

| Codex input | Required adapter behavior |
|-------------|---------------------------|
| `item/started` with string `item.id` | Store `item.id → {type, phase}` in `ctx.items`; emit nothing for plain `agentMessage`, `reasoning`, `plan`, or prompt scaffolding |
| `item/completed` with string `item.id` | Refresh `ctx.items` before projecting so late deltas keep metadata |
| `item/agentMessage/delta` with `params.delta` or `params.text` | Emit `progress` keeping `detail.text_delta`; set `detail.stream_id = params.itemId` if present (record inline `params.item` first) |
| Known `phase:"commentary"` / `type:"reasoning"` / `phase:"final_answer"` or unknown | Set `detail.kind` to `"commentary"` / `"reasoning"` / `"output"`; include `detail.phase` only when known |
| Completed `agentMessage` with `phase:"commentary"` | Emit `progress` with `detail.kind="commentary"` and summarized `text_delta` |
| Completed `agentMessage` with `phase:"final_answer"` or no phase | Emit `kind:"message"` — canonical completed assistant answer |

- **Consumers**: group deltas by `detail.stream_id`, route lanes by `detail.kind`, treat `kind:"message"` (not deltas) as authoritative final body.
- **Errors**: no `delta` and no `text` → emit nothing; missing/non-string `item.id` → skip `ctx.items` write; unknown `itemId`/`type`/`phase` → never throw, default `kind = "output"`; interleaved streams → preserve arrival order (never buffer/reorder globally).
- **Wrong vs Correct**: never emit bare `{ detail: { text_delta } }`; always emit `{ kind, text_delta, ...(itemId && { stream_id: itemId }), ...(meta?.phase && { phase: meta.phase }) }`.
- **Tests**: unit tests for `item/started` commentary classification, interleaved `final_answer`/`commentary` `stream_id` separation, unknown `itemId` fallback, and fixture replay.

---

## Channel Types, Taxonomy, Context & Routing

- **Channel type**: `chat` (default, timeline-first) vs `forum` (thread-list-first; `messages` pretty output shows reduced thread list unless event filters are set; `--raw` always prints JSONL). Legacy logs with `type:"thread"` / `"threads"` project to `chat` (NOT upgraded); CLI rejects `--type thread`/`threads` with `"Use '--type forum'"`.
- **`send` vs `post`**: `send` appends `kind:"message"` (never targets a thread); `post` appends `kind:"thread"` (only valid on `forum`).
- **Thread action taxonomy**: `opened`, `comment`, `status`, `labels`, `assignees`, `summary`, `processed`, `rename`.
- **Channel action taxonomy**: `title` (display metadata only; address stays the storage directory key — future address rename is a separate move op).
- **Context shape**: `{ type: "file"; path: string }` (absolute only) | `{ type: "raw"; text: string }`, allowed on channel `create` and thread `opened`. Readers normalize legacy `linkedContext` to `context`; new writes must NOT emit `linkedContext`.
- **Routing (`to`)**: omitted = broadcast. Workers consume only events matching their `to` (per `inboxPolicy`). CLI `--to <target>` passes broadcasts through and rejects explicit mismatches.
- **Terminal invariant**: every spawned worker emits exactly one `done` or supervisor-synthesized fallback; call `ShutdownController.markTerminalEmitted()` synchronously BEFORE `await appendEvent({kind: done|error})`.
- **Future event attribution**: keep `by` as display/filter alias (never user/org/permission schema) and `to` as routing handle. Planned base additions: `origin?: "cli" | "api" | "worker"` (move legacy create-event `origin: "run"` to `meta.trellis.createMode = "run"` before introducing `origin`) and pass-through `meta?: Record<string, unknown>` (external systems namespace under e.g. `meta.external.authorId`).

---

## Storage Layout Contract

```
<root>/                         # TRELLIS_CHANNEL_ROOT ?? ~/.trellis/channels
├── _legacy/ (.bucket)          # auto-migrated flat channels
├── _default/                   # reserved (unused)
├── _global/                    # global-scope channels
└── <projectKey(cwd)>/
    ├── .bucket                 # distinguishes bucket from legacy channel
    └── <channel-name>/
        ├── events.jsonl        # SOT, append-only
        ├── .seq                # last committed seq (repairable from events.jsonl)
        ├── <name>.lock         # O_EXCL append mutex (pid-stamped)
        ├── <worker>.pid / .worker-pid / .config / .log
        ├── <worker>.session-id # claude resume key (persists)
        ├── <worker>.thread-id  # codex resume key (persists)
        ├── <worker>.inbox-cursor # last forwarded seq (persists)
        ├── <worker>.shutdown-reason # one-shot external shutdown reason
        ├── <worker>.reservation     # pre-spawn budget reservation
        ├── <worker>.spawnlock       # per-worker spawn mutex
        └── .worker-guard.lock       # project-bucket budget mutex
```

- **Bucket discovery**: top-level dir is a bucket iff it contains `.bucket` OR is `_legacy` / `_default` / `_global` (reserved — `projectKey` never starts with `_`). Any other top-level dir containing `events.jsonl` auto-migrates to `_legacy/`.
- **Per-worker cleanup** (`cleanup(channel, worker)` in `supervisor.ts`): ALWAYS removes `pid`, `worker-pid`, `config`, `spawnlock`, `shutdown-reason`, `reservation`; NEVER removes `log`, `session-id`, `thread-id`, `inbox-cursor`, `events.jsonl`, `.seq`. (`channel rm` deletes the entire channel directory.)

---

## Env Wiring

| Variable | Default | Purpose |
|----------|---------|---------|
| `TRELLIS_CHANNEL_ROOT` | `~/.trellis/channels` | `channelRoot()` override |
| `TRELLIS_CHANNEL_PROJECT` | `projectKey(process.cwd())` | `currentProjectKey()` bucket lock |
| `TRELLIS_CHANNEL_AS` | `"main"` | `spawn.ts` default for `spawnedBy` lineage |
| `TRELLIS_CHANNEL_WORKER_IDLE_TIMEOUT` | config then `5m` | OOM-guard idle TTL (`0` disables) |
| `TRELLIS_CHANNEL_MAX_LIVE_WORKERS` | config then `6` | OOM-guard live-worker budget (`0` disables) |
| `TRELLIS_HOOKS` | set to `"0"` by supervisor | disables trellis hooks inside supervised workers (prevents recursive injection) |

**Precedence**: explicit `TRELLIS_CHANNEL_PROJECT` wins; otherwise derived from `process.cwd()`. `selectExistingChannelProject(name)` may mutate `process.env.TRELLIS_CHANNEL_PROJECT` on a unique cross-bucket match so subsequent calls share that bucket.
