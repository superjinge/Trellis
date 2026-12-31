# `trellis channel` — Signatures

## 2. Signatures

### CLI commands (`commands/channel/index.ts`)

```
trellis channel create <name> [opts]
  --scope <scope>        : project | global (default project)
  --type <type>          : chat | forum (default chat)
  --task <path>          : associated Trellis task directory (string)
  --project <slug>       : project metadata tag (string; NOT the bucket key)
  --labels <csv>         : comma-separated labels
  --description <text>   : stable channel description
  --context-file <abs-path> : absolute context file (repeatable)
  --context-raw <text>      : raw context text (repeatable)
  --cwd <path>           : cwd recorded in create event (default process.cwd())
  --by <agent>           : creator identity (default "main")
  --force                : if channel exists, kill workers + rmrf + recreate
  --ephemeral            : mark for hide-from-list + prune --ephemeral
  → stdout: "Created channel '<name>' at <abs-path>"
  → stderr (if --ephemeral): hint about list --all / prune --ephemeral
  → exit 0 success; throw if --force=false and channel exists

trellis channel spawn <name> [opts]
  --scope <scope>        : project | global
  --agent <name>         : load .trellis/agents/<name>.md (sets provider / as / system prompt)
  --provider <p>         : claude | codex (overrides agent)
  --as <worker-name>     : worker identifier (default = agent name)
  --cwd <path>           : worker cwd (default process.cwd())
  --model <id>           : model override
  --resume <id>          : resume an existing session/thread id
  --sandbox <mode>       : codex-only: read-only | workspace-write | danger-full-access
                           (default workspace-write; overrides thread/start sandbox
                           to match the user's main-session Codex permissions; ignored
                           for other providers; invalid value throws before spawn)
  --timeout <duration>   : auto-kill after duration (e.g. "30m", "1h", "7200s")
                           — no default; opt-in hard cutoff
  --warn-before <duration>: emit `supervisor_warning` before timeout
                           (default "5m"; "0ms" disables warning)
  --file <path>          : context file (repeatable, glob OK)
  --jsonl <path>         : manifest of {file, reason} entries (repeatable)
  --by <agent>           : caller identity recorded on `spawned` event
  --inbox-policy <policy>: explicitOnly | broadcastAndExplicit (default explicitOnly)
                           — durable worker inbox delivery policy recorded on `spawned`
  --idle-timeout <duration>: OOM-guard idle-cleanup TTL for this worker
                           (default 5m from .trellis/config.yaml; "0" disables idle cleanup;
                           supervisor self-terminates with `killed{reason:"idle-timeout"}`
                           when continuously idle past the TTL — never mid-turn)
  --max-live-workers <n> : spawn-time live-worker budget for this project/scope
                           (default 6 from .trellis/config.yaml; "0" disables the
                           budget check; expired idle workers are cleaned first,
                           then `spawn` rejects with an actionable error if still over)
  → stdout (one line, JSON): {"pid": number, "log": string, "worker": string}
  → throws if worker name in use, agent not found, provider missing, channel not found,
    or live-worker budget exhausted after expired idle cleanup

trellis channel send <name> [text] [opts]
  --as <agent>           : sender identity (REQUIRED)
  --scope <scope>        : project | global
  --to <agents>          : CSV of target worker names (default: broadcast)
  --stdin                : read body from stdin
  --text-file <path>     : read body from file
  --delivery-mode <mode> : appendOnly | requireKnownWorker | requireRunningWorker
  [text] positional      : inline body
  → stdout: appended event as JSON
  → throws if none of stdin/textFile/[text] provided

trellis channel interrupt <name> [text] [opts]
  --as <agent>           : requester identity (REQUIRED)
  --to <agent>           : target worker name (REQUIRED)
  --scope <scope>        : project | global
  --stdin                : read replacement instruction from stdin
  --text-file <path>     : read replacement instruction from file
  [text] positional      : inline replacement instruction
  → stdout: appended `interrupt_requested` event as JSON
  → supervisor appends `interrupted` and sends the replacement instruction to the worker

trellis channel wait <name> [opts]
  --as <agent>           : caller identity (REQUIRED, also default --to)
  --scope <scope>        : project | global
  --timeout <duration>   : max wait (no timeout = wait indefinitely)
  --from <agents>        : CSV — only wake on events from these authors
  --kind <kind[,kind...]> : only wake on these event kinds (CSV, OR semantics)
  --thread <key>         : only wake on this thread key
  --action <action>      : only wake on this thread action
  --to <target>          : only wake on events to this target (default = --as)
  --include-progress     : also wake on progress events
  --all                  : require EVERY agent in --from to emit a match (default: first-match wins)
  → stdout: matching event(s) as JSON (one line each)
  → exit 0 satisfied; exit 124 timeout
  → on --all timeout: stderr "timeout: still waiting on <csv>"

trellis channel messages <name> [opts]
  --scope <scope>        : project | global
  --raw                  : one JSON event per line
  --follow               : tail new events after history (Ctrl-C to stop)
  --last <N>             : show only the last N matching
  --since <seq>          : only events with seq > N
  --kind <kind>          : filter by kind
  --from <agents>        : filter by author (CSV)
  --to <target>          : filter by routing target
  --thread <key>         : filter by thread key
  --action <action>      : filter by thread action
  --no-progress          : hide progress events
  → stdout: formatted (default) or raw JSON event stream; forum channels default to thread list view unless event filters are set

trellis channel list [opts]
  --scope <scope>        : project | global
  --json                 : emit JSON array instead of table
  --project <slug>       : filter by `task` field substring
  --all                  : include ephemeral channels (marked with " *")
  --all-projects         : scan every project bucket (default: only cwd's project)
  → stdout: table or JSON
  → footer (if hidden ephemerals): "(N ephemeral channels hidden — use --all to show)"

trellis channel kill <name> [opts]
  --as <agent>           : worker name (REQUIRED)
  --scope <scope>        : project | global
  --force                : SIGKILL immediately (skip graceful)
  → exit 0 sent; non-zero if no such worker

trellis channel rm <name> [opts]
  --scope <scope>        : project | global
  → kill any live workers, rmrf channel dir
  → exit 0 removed; throws if not found

trellis channel title set <name> [opts]
  --scope <scope>        : project | global
  --as <agent>           : author identity (default "main")
  --title <text>         : display title; does not change channel address
  → stdout: appended `channel` title event as JSON

trellis channel title clear <name> [opts]
  --scope <scope>        : project | global
  --as <agent>           : author identity (default "main")
  → stdout: appended `channel` title clear event as JSON

trellis channel prune [opts]
  --scope <scope>        : project | global
  --all                  : remove all channels (except live + --keep)
  --empty                : remove channels with only the create event
  --idle <duration>      : remove channels whose last event is older than duration
  --ephemeral            : remove only ephemeral channels
  --keep <csv>           : whitelist channel names
  --yes                  : actually delete (default is dry-run)
  --dry-run              : show what would be removed (default behavior)
  → throws if --all/--empty/--idle/--ephemeral specified more than one
  → stdout: list of candidates + "(dry-run) would remove N" or "Removed N"

trellis channel run [name] [opts]
  (auto-generates name "run-<8hex>" if not provided, --ephemeral implied)
  --agent / --provider / --as / --cwd / --model / --file / --jsonl  : same as spawn
  --message <text>       : inline prompt
  --message-file <path>  : read prompt from file
  --stdin                : read prompt from stdin
  --timeout <duration>   : max wait for done (default 5m)
  → on success: stdout = worker's final message body, channel auto-rm'd, exit 0
  → on failure (error/killed/timeout): channel preserved, stderr "channel kept for inspection: <path>", exit 1

trellis channel post <name> <action> [opts]
  --as <agent>           : author identity (REQUIRED)
  --scope <scope>        : project | global
  --thread <key>         : thread key (required except action=opened)
  --title <text>         : thread title (opened)
  --text <text>          : event body (comment/opened)
  --stdin                : read event body from stdin
  --text-file <path>     : read event body from file
  --description <text>   : stable thread description
  --status <status>      : thread status
  --labels <csv>         : replace thread labels
  --assignees <csv>      : replace thread assignees
  --summary <text>       : thread summary
  --context-file <abs-path> : absolute context file (repeatable)
  --context-raw <text>      : raw context text (repeatable)
  → stdout: appended `thread` event as JSON
  → throws unless channel `type` is `forum`

trellis channel context add <name> [opts]
  --scope <scope>        : project | global
  --as <agent>           : author identity (default "main")
  --thread <key>         : mutate thread-level context instead of channel-level context
  --file <abs-path>      : absolute context file (repeatable)
  --raw <text>           : raw context text (repeatable)
  → stdout: appended `context` event as JSON

trellis channel context delete <name> [opts]
  --scope <scope>        : project | global
  --as <agent>           : author identity (default "main")
  --thread <key>         : mutate thread-level context instead of channel-level context
  --file <abs-path>      : absolute context file (repeatable)
  --raw <text>           : raw context text (repeatable)
  → stdout: appended `context` event as JSON

trellis channel context list <name> [opts]
  --scope <scope>        : project | global
  --thread <key>         : show thread-level context instead of channel-level context
  --raw                  : one context entry JSON per line
  → stdout: projected current context

trellis channel forum <name> [opts]
  --scope <scope>        : project | global
  --status <status>      : filter reduced thread list by status
  --raw                  : one reduced thread state JSON per line
  → stdout: thread list summary

trellis channel thread <name> <thread> [opts]
  --scope <scope>        : project | global
  --raw                  : one raw `thread` event per line
  → stdout: one thread timeline summary

trellis channel thread rename <name> <old-thread> <new-thread> [opts]
  --as <agent>           : author identity (REQUIRED)
  --scope <scope>        : project | global
  → stdout: appended `thread` rename event as JSON

```

### Internal modules

```ts
// store/paths.ts (storage-layer signatures)
channelRoot(): string                                       // TRELLIS_CHANNEL_ROOT ?? ~/.trellis/channels
projectKey(cwd: string): string                             // sanitize: /[\\/_]/g→"-" then /[^A-Za-z0-9.-]/g→"-"
currentProjectKey(): string                                 // TRELLIS_CHANNEL_PROJECT env ?? projectKey(process.cwd())
projectDir(project?: string): string                        // <root>/<project>
assertSafeName(name, kind = "channel"): void                // ^[A-Za-z0-9._-]+$, rejects "."/".."; throws "Invalid <kind> name: ..."
channelDir(name, project?: string): string                  // <root>/<project>/<name> — calls assertSafeName(name) first; the one chokepoint every helper below routes through, so create/rm/run/spawn all reject traversal names (see filesystem-safety.md §2)
eventsPath(name, project?): string                          // <channelDir>/events.jsonl
lockPath(name, project?): string                            // <channelDir>/<name>.lock
workerFile(name, worker, suffix, project?): string          // <channelDir>/<worker>.<suffix> — calls assertSafeName(worker, "worker")
workerLockPath(name, worker, project?): string              // <channelDir>/<worker>.spawnlock — calls assertSafeName(worker, "worker")
migrateLegacyChannels(): void                               // idempotent; moves flat → _legacy/
ensureBucketMarker(project: string): void                   // touch <project>/.bucket
listProjects(): string[]                                    // bucket names (has .bucket OR is reserved)
selectExistingChannelProject(name: string): string          // throws if not found / ambiguous
resolveChannelProjectForCreate(name, opts?): ChannelRef      // maps --scope to project bucket
resolveExistingChannelRef(name, opts?): ChannelRef           // resolves --scope and rejects global/project ambiguity

// store/events.ts
appendEvent(name, partial: Omit<ChannelEvent,'seq'|'ts'>, project?): Promise<ChannelEvent>
  // Atomic under withLock(lockPath(name)).
  // Assigns seq through `.seq` sidecar with JSONL tail validation/repair.
  // If partial.idempotencyKey is present, checks the durable JSONL inside
  // the same channel lock and returns the original same-kind event without
  // appending a duplicate. Empty keys and cross-kind key reuse are errors.
  // Must not full-scan events.jsonl on the normal append path.
  // Returns event with ts (ISO) and seq (monotonic).
readChannelEvents(name, project?): Promise<ChannelEvent[]>
readChannelMetadata(name, project?): Promise<ChannelMetadata>
reduceChannelMetadata(events): ChannelMetadata
  // Single source of truth for channel metadata projection.
  // Replays create metadata, legacy linkedContext, channel-level context
  // add/delete, and display title set/clear. Legacy type:"thread" /
  // type:"threads" are NOT upgraded to "forum" — they project to "chat".
isCreateEvent(ev): ev is CreateChannelEvent
isThreadEvent(ev): ev is ThreadChannelEvent
metadataFromCreateEvent(ev?): ChannelMetadata
  // Internal legacy compatibility helper only. Do not export from
  // @mindfoldhq/trellis-core/channel and do not call from CLI renderers.

watchEvents(name, filter: WatchFilter, opts?: {signal?, fromStart?, sinceSeq?, project?}): AsyncGenerator<ChannelEvent>
  // Default: from EOF (live tail). fromStart: from byte 0. sinceSeq: skip seq <= N.
  // Driven by fs.watch + 200ms poll fallback.

// store/filter.ts
matchesEventFilter(ev, filter): boolean
  // Single source of truth for kind/thread/action/from/to/progress matching.
  // Used by both historical `messages` reads and live `watchEvents`.

// store/thread-state.ts
reduceThreads(events): ThreadState[]
formatThreadList(states): string[]
  // Single source of truth for replaying thread state and rendering thread list rows.
  // ThreadState includes `lastSeq` so reduced state can point back to the last event.

// adapters/index.ts
interface WorkerAdapter {
  readonly provider: Provider;                              // "claude" | "codex"
  buildArgs(view: SupervisorView): string[];                // CLI args for spawn()
  createCtx(): AdapterCtx;                                  // per-worker state
  handshake?(args: {child, ctx, view}): Promise<void>;      // optional pre-traffic init
  isReady(ctx: AdapterCtx): boolean;                        // safe to forward inbox now?
  parseLine(line: string, ctx: AdapterCtx): ParseResult;    // stdout line → events + side effects
  encodeUserMessage(text: string, ctx: AdapterCtx): string;
  encodeInterruptMessage(text: string, ctx: AdapterCtx): string;
}

// supervisor/shutdown.ts
interface ShutdownController {
  request(signal: NodeJS.Signals, reason: "explicit-kill"|"timeout"|"crash"|"idle-timeout"): Promise<void>;
  claim(reason): boolean;                                   // sync intent latch (no ladder)
  isShuttingDown(): boolean;
  reason(): ShutdownReason | null;
  markTerminalEmitted(): void;                              // call BEFORE await appendEvent({kind:"done"|"error"})
  hasTerminalEvent(): boolean;
  finalizeOnExit(code: number|null, signal: NodeJS.Signals|null): Promise<void>;
  awaitFinalize(): Promise<void>;
}
```

---
