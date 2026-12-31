# `trellis channel` — Validation, Tests, Wrong vs Correct & File Reference

## 4. Validation & Error Matrix

### CLI-level

| Condition | Behavior |
|-----------|----------|
| `create <name>` and channel exists, no `--force` | throw `"Channel '<name>' already exists at <dir>. Use --force to overwrite."` |
| `create --force` with live workers | killLiveWorkers (SIGTERM → 1.5s → SIGKILL) → rmrf → recreate |
| `spawn` and channel not found | throw `"Channel '<name>' not found at <dir>"` |
| `spawn` with no `--provider` and no `--agent` providing it | throw `"Missing --provider (and the agent definition has no \`provider:\` frontmatter)"` |
| `spawn` with no `--as` and no `--agent` providing fallback name | throw `"Missing --as (no agent name to fall back to)"` |
| `spawn` and worker name already has a live pid | throw `"Worker '<as>' is already running in channel '<name>' (pid <N>)"` |
| `spawn` and `--provider` not in REGISTRY | exit 1, stderr `"--provider must be one of: claude, codex"` |
| `send` with none of `--stdin`/`--text-file`/`[text]` | throw (missing body) |
| `send`/`spawn`/`wait`/`messages`/`kill`/`rm` with channel in both project and global scopes but no `--scope` | throw `"Channel '<name>' exists in global and project scopes. Use --scope global or --scope project."` before writing |
| `post` against a `chat` channel | throw `"Channel '<name>' is type 'chat'. 'post' requires a forum channel."` |
| `post <action>` with invalid action | throw `"Invalid thread action '<action>'..."` |
| `post` without `--thread` for non-`opened` action | throw `"--thread is required unless action is 'opened'"` |
| `--context-file <path>` with relative path | throw `"--context-file must be absolute: <path>"` |
| `wait --all` without `--from` | throw `"--all requires --from <a,b,...>"` |
| `wait` timeout | exit 124; if `--all`, stderr `"timeout: still waiting on <csv>"` |
| `prune` with >1 of `--all/--empty/--idle/--ephemeral` | throw `"prune flags are mutually exclusive: <flags>. Pick one."` |
| `prune` without `--yes` | print candidates + `(dry-run)` notice; exit 0 without deleting |
| `run` worker exits with `error` or `killed` before `done` | exit 1, stderr `"channel kept for inspection: <path>"` |
| `selectExistingChannelProject(name)` channel exists in ≥2 project buckets | throw `"Channel '<name>' exists in multiple project buckets: <csv>. Run from the owning project cwd or use --scope."` |
| `selectExistingChannelProject(name)` not found anywhere | throw `"Channel '<name>' not found in current project bucket (<key>) or any known project bucket"` |

### Supervisor-level

| Condition | Behavior |
|-----------|----------|
| `child.on("error")` before `child.once("spawn")` (ENOENT etc.) | emit ONE `error{message:"worker spawn failed: ..."}`, run `cleanup()`, `process.exit(1)` — NO `spawned` event |
| Duplicate `child.on("error")` fire after spawn-fail handled | guard with `if (spawnFailed) return` — no double event |
| Post-spawn `error` (worker died after start) | `await appendEvent({kind:"error", message})` THEN `await shutdown.request("SIGTERM", "crash")` — ordering enforced via async IIFE |
| Adapter handshake throws | `await appendEvent({kind:"error", detail:{source:"handshake"}, message})` THEN `shutdown.request("SIGTERM", "crash")` |
| Shutdown requested during `await spawnSettled` | after settle, check `shutdown.isShuttingDown()` — if true, `await shutdown.awaitFinalize()` and return (no `spawned` event written) |
| `child.on("exit")` and adapter never emitted done/error | `finalizeOnExit` synthesises `done{synthesized:true, exit_code:0}` (code=0) or `error{synthesized:true, exit_code, exit_signal}` (otherwise). `by` = worker name (NOT `supervisor:<worker>`) so `wait --from <worker>` wakes. |
| `child.on("exit")` and shutdown was requested | NO synthesis (`killed` event already serves as terminal). `finalizeOnExit` only `await killedPromise` then exits. |
| Kill ladder liveness check | `child.exitCode === null && child.signalCode === null` (NOT `child.killed` — that means "kill() called", not "process exited") |

### Security boundaries

| Surface | Validator | Reject behavior |
|---------|-----------|-----------------|
| Channel / worker name as a path segment (create/rm/run/spawn/…) | `assertSafeName(name, kind)` — `^[A-Za-z0-9._-]+$`, rejects `.`/`..` — called inside `channelDir` (and `workerFile`/`workerLockPath` for the worker segment), the one chokepoint every path helper routes through | throw `"Invalid <kind> name: ..."` before any filesystem call (see [Filesystem Safety](../filesystem-safety.md) §2) |
| Worker / channel name in protocol prompt | `safeIdentifier(s)` strips `/[\r\n\x00-\x08\x0b-\x1f\x7f]/` | silent strip (still produces a valid string) — defense-in-depth on top of the `assertSafeName` chokepoint above, not a substitute for it |
| `--file <path>` | `jailedRealpath(path, cwd)` requires `realpath(path).startsWith(realpath(cwd) + sep)` | skip file, stderr warn |
| `--jsonl <path>` | same jail | skip manifest entry, stderr warn |
| Symlink swap during read | `lstat` BEFORE `stat` to detect symlinks before resolve | treat as not found |
| `--agent <name>` | `/^[A-Za-z0-9._-]+$/` regex | throw |
| `--agent` resolved path | `realpath(path).startsWith(realpath(agentsRoot) + sep)` | throw |
| Frontmatter parse | `Object.create(null)`, reject keys in `["__proto__","prototype","constructor"]` | skip key |
| Context file per-file size | `MAX_PER_FILE_BYTES = 1_000_000` (1MB) | truncate + stderr warn |
| Context total size | `WARN_TOTAL_BYTES = 500_000` (500KB) | stderr warn (still loads) |

---

## 5. Good / Base / Bad Cases

### Case A — `channel run` happy path

**Good** (typical short task):
```bash
$ TRELLIS_CHANNEL_ROOT=/tmp/test trellis channel run --provider codex --message "say hi in 3 words"
Hi, glad you're here.
$ echo $?
0
$ ls /tmp/test/.../-tmp-*/run-*/   # ← channel removed after success
ls: ... No such file or directory
```

**Base** (normal CR with single worker):
```bash
$ trellis channel run --agent check --message-file /tmp/cr-brief.md --timeout 15m
## Files Checked
...
Issues Found
- ...
$ echo $?
0
```

**Bad** (provider missing → spawn-fail → channel kept for inspection):
```bash
$ PATH=/usr/bin trellis channel run --provider claude --message "hi" --timeout 30s
channel kept for inspection: /Users/.../-.../-run-4a520e0f
(ephemeral — will be removed by `channel prune --ephemeral`)
Error: timeout waiting for cx done
$ echo $?
1
# events.jsonl has [create, error] only — no spawned (correctly suppressed by pre-spawn guard)
```

### Case B — Multi-worker review with `wait --all`

**Good**:
```bash
trellis channel create cr-feature --ephemeral
trellis channel spawn cr-feature --agent check
trellis channel spawn cr-feature --agent check --provider codex --as check-cx
trellis channel send cr-feature --as main --to check --text-file brief.md
trellis channel send cr-feature --as main --to check-cx --text-file brief.md
trellis channel wait cr-feature --as main --kind done --from check,check-cx --all --timeout 15m
# stdout: two done event JSON lines (one per worker)
# exit 0 (both finished)
```

**Bad** (one worker times out):
```bash
trellis channel wait cr-feature --as main --kind done --from check,check-cx --all --timeout 30s
# stdout: only `done` from check (if any)
# stderr: "timeout: still waiting on check-cx"
# exit 124
```

### Case C — Cross-cwd addressing

**Good** (channel created in trellis repo, accessed from /tmp via unique-match fallback):
```bash
$ cd /Users/me/work/trellis && trellis channel create unique-name
$ cd /tmp && trellis channel send unique-name --as main --text "hi"
# selectExistingChannelProject finds unique-name in only one bucket → mutates env → succeeds
```

**Bad** (same name exists in multiple buckets):
```bash
$ cd /tmp && trellis channel send cr-r1 --as main --text "hi"
Error: Channel 'cr-r1' exists in multiple project buckets: -Users-me-work-trellis, -Users-me-work-app. Run from the owning project cwd or use --scope.
```

### Case D — Global forum channel

**Good** (local feedback channel shared across projects):
```bash
trellis channel create trellis-issue --scope global --type forum \
  --description "Local Trellis feedback channel" \
  --context-file /Users/me/work/Trellis/.trellis/spec/cli/backend/commands-channel.md
trellis channel post trellis-issue opened --scope global --as main \
  --thread forum-mode \
  --title "Forum mode" \
  --description "Track forum feedback." \
  --labels channel,ux
trellis channel post trellis-issue comment --scope global --as arch \
  --thread forum-mode \
  --text "Reviewed the functional shape."
trellis channel messages trellis-issue --scope global
# forum-mode [open] Forum mode labels=channel,ux
```

**Bad** (`send` is not a thread primitive):
```bash
trellis channel send trellis-issue --scope global --as main --thread forum-mode "hi"
# Error: unknown option '--thread'
```

### Case E — Spawn-fail event sequence

**Wrong** (pre-r5 behavior, never ship):
```
[create]
[spawned] pid=undefined        ← misleading, worker never started
[error]                        ← race with spawned
[killed]                       ← duplicate noise
# supervisor never exits (Node didn't emit `exit` for ENOENT)
```

**Correct** (post-r5):
```
[create]
[error] message="worker spawn failed: spawn claude ENOENT"
# supervisor process.exit(1); no spawned, no killed; pid file cleaned
```

---

## 6. Tests Required

| Surface | Test type | Assertion points |
|---------|-----------|-------------------|
| `paths.projectKey(cwd)` | unit | (a) `"/Users/x"` → `"-Users-x"`, (b) backslash → `-`, (c) CJK/spaces/`#` → `-`, (d) idempotent on re-sanitized input |
| `TRELLIS_CHANNEL_ROOT` override | integration | create a channel with env override; assert events land under that root, not `~/.trellis/channels` |
| Global/project scope collision | integration | create same name in `_global` and current project; unscoped write throws before appending, explicit `--scope global` succeeds |
| Thread reducer | unit/integration | create `type=forum`; post `opened` + `comment` + `status`; assert reduced state has title/status/labels/assignees/comment count |
| Thread reducer cursor | unit/integration | reduced state records `lastSeq` from the last thread event applied |
| Thread pretty output | integration | default thread list prints the thread-view hint; create/thread event views print description and context summaries |
| `matchesEventFilter` | unit | kind/from/thread/action/progress/to semantics match both `messages` and `watchEvents` consumers |
| `parseCsv` helper | unit | comma-separated options share trimming and empty-entry behavior |
| `post` chat rejection | integration | create default `chat`; `post opened` throws and events.jsonl remains unchanged |
| `context` validation | unit/integration | absolute file path accepted; relative file path rejected; raw empty rejected; legacy `linkedContext` reads into normalized `context` |
| Metadata reducer | unit/integration | create metadata, legacy `linkedContext`, channel-level context add/delete, title set/clear, and legacy `type:"thread"` project through `reduceChannelMetadata` |
| Thread rename reducer | unit/integration | conflict rejected; alias chain resolves; old-key `showThread` includes pre-rename and late old-key events; thread context follows alias resolver |
| `paths.migrateLegacyChannels()` | integration | (a) flat dir with events.jsonl → moves to `_legacy/<name>/`, (b) bucket marker dir → skipped, (c) `_legacy`/`_default` → skipped, (d) idempotent (no-op second call) |
| `paths.selectExistingChannelProject(name)` | integration | (a) current bucket has channel → returns currentProjectKey, (b) only one other bucket has it → mutates env + returns that bucket, (c) two buckets have it → throws with `Channel '<name>' exists in multiple` message, (d) none have it → throws with current bucket name in error |
| `appendEvent` atomicity | concurrent | spawn N parallel `appendEvent` calls; assert seqs are strictly monotonic 1..N with no duplicates or gaps |
| `appendEvent` sidecar recovery | unit/integration | (a) missing `.seq` rebuilds from JSONL, (b) non-integer `.seq` rebuilds from JSONL, (c) `.seq` lower than JSONL tail repairs without duplicate seq, (d) `.seq` higher than JSONL tail repairs without a gap |
| `withLock` stale-lock recovery | unit | write lockfile with dead-pid contents; subsequent `withLock` call recovers and proceeds |
| `watchEvents` modes | integration | (a) default reads from EOF, (b) `fromStart:true` reads from byte 0, (c) `sinceSeq:N` skips events with seq ≤ N |
| `matchesFilter` `to` semantics | unit | (a) event with no `to` passes when filter.to set (broadcast OK), (b) event with `to=X` only passes filter.to=X, (c) `filter.to="exclusive"` requires explicit `to` |
| Spawn-fail path (ENOENT) | e2e | `PATH=/no/claude trellis channel spawn ...` → events.jsonl has ONE error event, no spawned, no killed; supervisor exited; pid file removed |
| Happy turn (claude / codex) | e2e | spawn → send "hi" → wait done; assert events sequence is `create → spawned → message(to) → ...progress... → message(by:worker) → done` with no synthesised events |
| Codex streamed delta metadata | unit/fixture | `parseCodexLine` stores `item/started` metadata; deltas keep `text_delta`, add `kind`, add `stream_id` from `itemId`, and route interleaved `final_answer` / `commentary` streams into different lanes |
| Cold-exit fallback synthesis | e2e | kill worker child PID directly (bypassing supervisor); assert `finalizeOnExit` synthesises terminal event with `by=workerName`, `synthesized:true` |
| Kill ladder | e2e | `channel kill`, assert events.jsonl has `killed{reason:"explicit-kill", signal:"SIGTERM"}` AND supervisor process gone within 6s |
| `markTerminalEmitted` race | concurrent | trigger adapter `done` and `child.on("exit")` near-simultaneously; assert exactly one terminal event (no duplicate synthesised one) |
| `wait --all` satisfaction | integration | spawn 2 workers, send each a prompt; `wait --all --from a,b --kind done`; assert exit 0 after both done events seen |
| `wait --all` timeout | integration | spawn 2 workers; kill one before it can done; `wait --all` exits 124 with `"timeout: still waiting on <killed-one>"` on stderr |
| `channel run` success cleanup | e2e | run happy; assert channel directory does not exist after exit |
| `channel run` failure preserves | e2e | run with bad provider; assert exit 1, stderr matches "channel kept for inspection:", channel directory still exists, `events.jsonl` has create+error |
| `--ephemeral` create + list + prune | integration | (a) `list` default hides, (b) `list --all` shows with `*`, (c) `list` footer prints "(N ephemeral channels hidden ...)", (d) `prune --ephemeral` only deletes ephemeral, (e) `prune --ephemeral --idle 1h` throws mutex error |
| Path-traversal jail | security | `--file /etc/passwd` from cwd `/tmp/work` → file skipped, stderr warn |
| `assertSafeName` / `channelDir` traversal guard | security | (a) `".."`, `"."`, `"../x"`, `"../../x"`, `"a/b"`, `"a\b"` → throw `Invalid channel name`, (b) ordinary names (`"a"`, `"chat-only"`, `"a.b"`) accepted, (c) `channelDir("../../escape")` throws before resolving a path — duplicated in both `core` and `cli` copies of `paths.ts` |
| Agent name validator | security | `--agent ../../evil` → throw |
| Frontmatter prototype pollution | security | a `.trellis/agents/<name>.md` fixture with `__proto__: ...` frontmatter → key dropped, no pollution observable |
| `safeIdentifier` | unit | newline / NUL / control chars stripped from worker name in protocol prompt |

---

## 7. Wrong vs Correct (key patterns)

### Pattern 1 — Marking adapter-emitted terminal events

**Wrong** (race with `finalizeOnExit`):
```ts
for (const ev of result.events) {
  await appendEvent(channelName, ev);     // ← worker process may exit during this await
  if (ev.kind === "done" || ev.kind === "error") {
    shutdown.markTerminalEmitted();        // ← too late; finalizeOnExit already synthesised a fallback
  }
}
```

**Correct** (sync-prepend the claim):
```ts
for (const ev of result.events) {
  if (ev.kind === "done" || ev.kind === "error") {
    shutdown.markTerminalEmitted();        // ← sync; finalizeOnExit observes this immediately
  }
  await appendEvent(channelName, ev);
}
```

### Pattern 2 — Post-spawn error handler ordering

**Wrong** (killed may land before error):
```ts
child.on("error", err => {
  void appendEvent({kind:"error", message: err.message});
  void shutdown.request("SIGTERM", "crash");   // ← runs in parallel; killed-append may win the lock
});
```

**Correct** (await error first, then request shutdown):
```ts
child.on("error", err => {
  if (spawnFailed) return;                    // L1 fix: defend against double-fire
  shutdown.claim("crash");                    // ← sync intent so concurrent code sees isShuttingDown
  void (async () => {
    try {
      await appendEvent({kind:"error", message: err.message});
    } catch { /* ignore — exiting anyway */ }
    await shutdown.request("SIGTERM", "crash");
  })();
});
```

### Pattern 3 — Liveness check in kill ladder

**Wrong** (`child.killed` is "kill() was called", not "process exited"):
```ts
setTimeout(() => {
  if (!child.killed) child.kill("SIGKILL");   // ← never fires, child.killed=true after first kill()
}, GRACE_MS);
```

**Correct**:
```ts
setTimeout(() => {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
  }
}, GRACE_MS);
```

### Pattern 4 — Resolving a channel from a different cwd

**Wrong** (assumes current bucket):
```ts
const dir = channelDir(name);                 // ← uses cwd-derived bucket; throws if user is in /tmp
```

**Correct** (resolve before using paths):
```ts
selectExistingChannelProject(name);            // mutates TRELLIS_CHANNEL_PROJECT env if needed
const dir = channelDir(name);                 // ← now reads the locked env
```

### Pattern 5 — Synthesised terminal event author

**Wrong** (breaks `wait --from <worker>`):
```ts
await appendEvent({
  kind: "done",
  by: `supervisor:${workerName}`,             // ← wait --from worker --kind done won't wake
  synthesized: true,
});
```

**Correct**:
```ts
await appendEvent({
  kind: "done",
  by: workerName,                             // ← same `by` as adapter would have used
  synthesized: true,
});
```

---

## File Reference

```
commands/channel/
├── index.ts                  CLI Commander registration
├── create.ts                 channel create
├── spawn.ts                  channel spawn + supervisor fork
├── send.ts                   channel send
├── wait.ts                   channel wait (+ --all)
├── messages.ts               channel messages (+ --follow)
├── threads.ts                channel post / forum / thread
├── list.ts                   channel list (+ --all-projects / --all)
├── rm.ts                     channel rm + prune
├── kill.ts                   channel kill
├── run.ts                    channel run (one-shot wrapper)
├── supervisor.ts             supervisor process orchestrator
├── supervisor/shutdown.ts    ShutdownController state machine
├── supervisor/stdout.ts      line-pump + applyParseResult
├── supervisor/inbox.ts       inbox watcher + cursor
├── supervisor/idle.ts        OOM-guard idle timer (pause / reset / cancel)
├── guard.ts                  OOM-guard policy + spawn-time scan + idle cleanup
├── adapters/index.ts         WorkerAdapter REGISTRY + Provider type
├── adapters/types.ts         AdapterEvent / ParseResult shapes
├── adapters/claude.ts        Claude stream-JSON adapter
├── adapters/codex.ts         Codex app-server JSON-RPC adapter
├── store/paths.ts            project bucket helpers + migration
├── store/events.ts           appendEvent + ChannelEvent kind taxonomy
├── store/schema.ts           scope/type/thread/context parsers
├── store/filter.ts           shared event filtering SOT
├── store/thread-state.ts     thread replay + thread list formatting SOT
├── store/lock.ts             withLock (O_EXCL + stale-pid recovery)
├── store/watch.ts            watchEvents (fs.watch + poll fallback)
├── context-loader.ts         --file / --jsonl injection (jailed realpath)
└── agent-loader.ts           --agent loader (frontmatter parse + path jail)
```

---

## Future work (not in scope of this spec)

- **`StorageAdapter` abstraction** for cloud-backed stores (S3 / DynamoDB / Redis). Today `store/*` calls `fs.*` directly; adapter pattern is the prerequisite for any non-local backend.
- **events.jsonl rotation** — triggers when single file > 100MB OR > 100k events. Schema split + reader-merge is the open design question.
- **Event attribution + pass-through metadata** — keep `by` as a lightweight alias, add `origin: "cli"|"api"|"worker"` for the write entrypoint, and store business identity/context in `meta` without teaching Trellis user/org semantics.
- **GUI frontend** consuming `events.jsonl` via fs.watch (Electron) or polling. CLI render rules in `messages.ts` translate directly.
