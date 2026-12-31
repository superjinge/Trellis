# `trellis channel` — Signatures

## CLI Commands (`commands/channel/index.ts`)

| Command | Options (default) | Output / Exit / Throw |
|---------|-------------------|-----------------------|
| `create <name>` | `--scope project\|global` (`project`), `--type chat\|forum` (`chat`), `--task <path>`, `--project <slug>` (metadata only, NOT bucket key), `--labels <csv>`, `--description <text>`, `--context-file <abs>` (repeat), `--context-raw <text>` (repeat), `--cwd <path>` (cwd), `--by <agent>` (`"main"`), `--force` (kill+rmrf+recreate), `--ephemeral` | `"Created channel '<name>' at <abs-path>"`; stderr hint if ephemeral; exit 0; throws if exists w/o `--force` |
| `spawn <name>` | `--scope`, `--agent <name>` (`.trellis/agents/<name>.md`), `--provider claude\|codex`, `--as <worker>` (agent name), `--cwd` (cwd), `--model <id>`, `--resume <id>`, `--sandbox read-only\|workspace-write\|danger-full-access` (codex-only, default `workspace-write`, invalid throws before spawn), `--timeout <dur>` (no default, opt-in hard cutoff), `--warn-before <dur>` (`5m`; `0ms` disables), `--file <path>` (repeat, glob OK), `--jsonl <path>` (repeat `{file,reason}` manifest), `--by <agent>`, `--inbox-policy explicitOnly\|broadcastAndExplicit` (`explicitOnly`), `--idle-timeout <dur>` (`5m`; `0` disables), `--max-live-workers <n>` (`6`; `0` disables) | JSON line `{"pid","log","worker"}`; throws if worker live, agent/provider/channel missing, or live budget exhausted after idle cleanup |
| `send <name> [text]` | `--as <agent>` (req), `--scope`, `--to <csv>` (broadcast), `--stdin`, `--text-file <path>`, `--delivery-mode appendOnly\|requireKnownWorker\|requireRunningWorker` | appended event JSON; throws if no body |
| `interrupt <name> [text]` | `--as <agent>` (req), `--to <agent>` (req), `--scope`, `--stdin`, `--text-file <path>` | appended `interrupt_requested` JSON; supervisor appends `interrupted` + forwards replacement |
| `wait <name>` | `--as <agent>` (req, default `--to`), `--scope`, `--timeout <dur>` (indefinite), `--from <csv>`, `--kind <csv>` (OR), `--thread <key>`, `--action <action>`, `--to <target>`, `--include-progress`, `--all` (require every `--from`) | matching event JSON lines; exit 0 satisfied, 124 timeout (`--all` stderr `"timeout: still waiting on <csv>"`) |
| `messages <name>` | `--scope`, `--raw` (JSONL), `--follow`, `--last <N>`, `--since <seq>`, `--kind`, `--from <csv>`, `--to`, `--thread`, `--action`, `--no-progress` | formatted/raw stream; forum defaults to thread list unless event filters set |
| `list` | `--scope`, `--json`, `--project <slug>` (`task` substr), `--all` (show ephemerals w/ `*`), `--all-projects` (all buckets vs cwd) | table/JSON; footer `"(N ephemeral channels hidden — use --all to show)"` |
| `kill <name>` | `--as <agent>` (req), `--scope`, `--force` (immediate SIGKILL) | exit 0 sent; non-zero if no worker |
| `rm <name>` | `--scope` | kills live workers, `rmrf` dir; exit 0; throws if missing |
| `title set <name>` | `--scope`, `--as` (`"main"`), `--title <text>` (display only, not address) | appended `channel` title event JSON |
| `title clear <name>` | `--scope`, `--as` (`"main"`) | appended `channel` title clear event JSON |
| `prune` | `--scope`, `--all`, `--empty` (create-only), `--idle <dur>`, `--ephemeral` (mutually exclusive — >1 throws), `--keep <csv>`, `--yes` (else dry-run), `--dry-run` | candidates + dry-run/removed count |
| `run [name]` | auto-name `run-<8hex>`, `--ephemeral` implied; `--agent`/`--provider`/`--as`/`--cwd`/`--model`/`--file`/`--jsonl`; `--message`/`--message-file`/`--stdin`; `--timeout <dur>` (`5m`) | success: stdout final body, auto-rm, exit 0; failure: dir preserved, stderr `"channel kept for inspection: <path>"`, exit 1 |
| `post <name> <action>` | `--as` (req), `--scope`, `--thread <key>` (req except `opened`), `--title`, `--text`/`--stdin`/`--text-file`, `--description`, `--status`, `--labels <csv>`, `--assignees <csv>`, `--summary`, `--context-file <abs>` (repeat), `--context-raw <text>` (repeat) | appended `thread` event JSON; throws unless `type==="forum"` |
| `context add\|delete <name>` | `--scope`, `--as` (`"main"`), `--thread <key>` (else channel-level), `--file <abs>` (repeat), `--raw <text>` (repeat) | appended `context` event JSON |
| `context list <name>` | `--scope`, `--thread <key>`, `--raw` | projected context |
| `forum <name>` | `--scope`, `--status <status>`, `--raw` | reduced thread list |
| `thread <name> <thread>` | `--scope`, `--raw` | thread timeline / raw `thread` events |
| `thread rename <name> <old> <new>` | `--as` (req), `--scope` | appended `thread` rename event JSON |

## Internal Module Signatures

```ts
// store/paths.ts
channelRoot(): string                           // TRELLIS_CHANNEL_ROOT ?? ~/.trellis/channels
projectKey(cwd: string): string                 // /[\\/_]/g→"-" then /[^A-Za-z0-9.-]/g→"-"
currentProjectKey(): string                     // TRELLIS_CHANNEL_PROJECT ?? projectKey(cwd)
projectDir(project?: string): string            // <root>/<project>
assertSafeName(name, kind = "channel"): void    // ^[A-Za-z0-9._-]+$, rejects "."/".."
channelDir(name, project?): string              // calls assertSafeName(name) first — single chokepoint (filesystem-safety.md §2)
eventsPath(name, project?): string              // <channelDir>/events.jsonl
lockPath(name, project?): string                // <channelDir>/<name>.lock
workerFile(name, worker, suffix, project?): string // calls assertSafeName(worker, "worker")
workerLockPath(name, worker, project?): string  // <channelDir>/<worker>.spawnlock; assertSafeName(worker, "worker")
migrateLegacyChannels(): void                   // idempotent flat → _legacy/
ensureBucketMarker(project: string): void       // touch <project>/.bucket
listProjects(): string[]                        // dirs with .bucket or reserved name
selectExistingChannelProject(name): string      // throws if missing or ambiguous
resolveChannelProjectForCreate(name, opts?): ChannelRef
resolveExistingChannelRef(name, opts?): ChannelRef // rejects global/project collision w/o --scope

// store/events.ts
appendEvent(name, partial: Omit<ChannelEvent, "seq" | "ts">, project?): Promise<ChannelEvent>
  // Atomic under withLock(lockPath(name)). Uses .seq sidecar + JSONL tail validation/repair.
  // Must NOT full-scan events.jsonl on normal unkeyed appends.
  // If partial.idempotencyKey set: checks durable JSONL inside lock, returns original same-kind event;
  // empty keys and cross-kind reuse throw.
readChannelEvents(name, project?): Promise<ChannelEvent[]>
readChannelMetadata(name, project?): Promise<ChannelMetadata>
reduceChannelMetadata(events): ChannelMetadata
  // SOT projection: create metadata, legacy linkedContext, channel context add/delete, title set/clear.
  // Legacy type:"thread" / "threads" project to "chat" (never upgraded to "forum").
isCreateEvent(ev): ev is CreateChannelEvent
isThreadEvent(ev): ev is ThreadChannelEvent
metadataFromCreateEvent(ev?): ChannelMetadata   // internal legacy helper only; do NOT export or call from CLI renderers
watchEvents(name, filter: WatchFilter, opts?: { signal?; fromStart?; sinceSeq?; project? }): AsyncGenerator<ChannelEvent>
  // Default from EOF; fromStart byte 0; sinceSeq skips <= N. fs.watch + 200ms poll fallback.

// store/filter.ts & store/thread-state.ts
matchesEventFilter(ev, filter): boolean         // SOT for kind/thread/action/from/to/progress
reduceThreads(events): ThreadState[]            // includes lastSeq cursor
formatThreadList(states): string[]

// adapters/index.ts
interface WorkerAdapter {
  readonly provider: Provider;                  // "claude" | "codex"
  buildArgs(view: SupervisorView): string[];
  createCtx(): AdapterCtx;
  handshake?(args: { child; ctx; view }): Promise<void>;
  isReady(ctx: AdapterCtx): boolean;
  parseLine(line: string, ctx: AdapterCtx): ParseResult;
  encodeUserMessage(text: string, ctx: AdapterCtx): string;
  encodeInterruptMessage(text: string, ctx: AdapterCtx): string;
}

// supervisor/shutdown.ts
interface ShutdownController {
  request(signal: NodeJS.Signals, reason: "explicit-kill" | "timeout" | "crash" | "idle-timeout"): Promise<void>;
  claim(reason): boolean;                       // sync intent latch (no ladder)
  isShuttingDown(): boolean;
  reason(): ShutdownReason | null;
  markTerminalEmitted(): void;                  // call sync BEFORE await appendEvent({kind:"done"|"error"})
  hasTerminalEvent(): boolean;
  finalizeOnExit(code: number | null, signal: NodeJS.Signals | null): Promise<void>;
  awaitFinalize(): Promise<void>;
}
```
