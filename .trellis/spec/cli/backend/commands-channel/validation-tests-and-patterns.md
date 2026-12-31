# `trellis channel` — Validation, Tests, Wrong vs Correct & Layout

## Validation & Error Matrix

### CLI-level

| Condition | Behavior |
|-----------|----------|
| `create` exists, no `--force` | throw `"Channel '<name>' already exists at <dir>. Use --force to overwrite."` |
| `create --force` w/ live workers | `killLiveWorkers` (SIGTERM → 1.5s → SIGKILL) → `rmrf` → recreate |
| `spawn` channel missing | throw `"Channel '<name>' not found at <dir>"` |
| `spawn` no `--provider` / agent frontmatter | throw `"Missing --provider (and the agent definition has no \`provider:\` frontmatter)"` |
| `spawn` no `--as` / agent fallback | throw `"Missing --as (no agent name to fall back to)"` |
| `spawn` worker live pid | throw `"Worker '<as>' is already running in channel '<name>' (pid <N>)"` |
| `spawn` invalid `--provider` | exit 1, stderr `"--provider must be one of: claude, codex"` |
| `send` no body | throw (require `--stdin`, `--text-file`, or `[text]`) |
| Unscoped `send`/`spawn`/`wait`/`messages`/`kill`/`rm` in both global & project | throw `"Channel '<name>' exists in global and project scopes. Use --scope global or --scope project."` before write |
| `post` on `chat` channel | throw `"Channel '<name>' is type 'chat'. 'post' requires a forum channel."` |
| `post` invalid action | throw `"Invalid thread action '<action>'..."` |
| `post` non-`opened` w/o `--thread` | throw `"--thread is required unless action is 'opened'"` |
| `--context-file` relative | throw `"--context-file must be absolute: <path>"` |
| `wait --all` w/o `--from` | throw `"--all requires --from <a,b,...>"` |
| `wait` timeout | exit 124 (`--all` stderr `"timeout: still waiting on <csv>"`) |
| `prune` >1 of `--all`/`--empty`/`--idle`/`--ephemeral` | throw `"prune flags are mutually exclusive: <flags>. Pick one."` |
| `prune` w/o `--yes` | print candidates + `(dry-run)`, exit 0 |
| `run` exits `error`/`killed` before `done` | exit 1, stderr `"channel kept for inspection: <path>"`, preserve dir |
| `selectExistingChannelProject` ≥2 buckets | throw `"Channel '<name>' exists in multiple project buckets: <csv>. Run from the owning project cwd or use --scope."` |
| `selectExistingChannelProject` nowhere | throw `"Channel '<name>' not found in current project bucket (<key>) or any known project bucket"` |

### Supervisor-level

| Condition | Behavior |
|-----------|----------|
| `child.on("error")` pre-`spawn` (ENOENT etc.) | single `error{message:"worker spawn failed: ..."}`, `cleanup()`, `process.exit(1)` — no `spawned`/`killed` |
| Duplicate `child.on("error")` post-spawn-fail | guard `if (spawnFailed) return` |
| Post-spawn `error` | `shutdown.claim("crash")`, `await appendEvent({kind:"error", message})`, then `await shutdown.request("SIGTERM", "crash")` |
| Adapter handshake throws | `await appendEvent({kind:"error", detail:{source:"handshake"}, message})`, then `shutdown.request("SIGTERM", "crash")` |
| Shutdown requested during `await spawnSettled` | if `shutdown.isShuttingDown()`, `await shutdown.awaitFinalize()` and return (no `spawned`) |
| `child.on("exit")` w/o adapter terminal | `finalizeOnExit` synthesizes `done{synthesized:true, exit_code:0}` or `error{synthesized:true, exit_code, exit_signal}` with `by: workerName` (not `supervisor:<worker>`) |
| `child.on("exit")` after shutdown requested | no synthesis (`killed` is terminal); await `killedPromise` then exit |
| Kill ladder liveness | `child.exitCode === null && child.signalCode === null` (not `child.killed`) |

### Security Boundaries

| Surface | Validator | Reject |
|---------|-----------|--------|
| Channel/worker path segment | `assertSafeName(name, kind)` (`^[A-Za-z0-9._-]+$`, no `.`/`..`) in `channelDir` / `workerFile` / `workerLockPath` | throw `"Invalid <kind> name: ..."` before fs call ([Filesystem Safety](../filesystem-safety.md) §2) |
| Protocol prompt identifiers | `safeIdentifier(s)` strips `/[\r\n\x00-\x08\x0b-\x1f\x7f]/` | silent strip (defense-in-depth, not substitute for `assertSafeName`) |
| `--file` / `--jsonl` | `jailedRealpath(path, cwd)` (`realpath(path).startsWith(realpath(cwd) + sep)`) | skip, stderr warn |
| Symlink swap on read | `lstat` before `stat` | treat as not found |
| `--agent <name>` | `/^[A-Za-z0-9._-]+$/` + `realpath` inside `agentsRoot` | throw |
| Frontmatter parse | `Object.create(null)`, drop `__proto__`/`prototype`/`constructor` | skip key |
| Context size | `MAX_PER_FILE_BYTES = 1_000_000` (truncate+warn); `WARN_TOTAL_BYTES = 500_000` (warn) | stderr warn |

---

## Tests Required

| Surface | Assertions |
|---------|------------|
| `projectKey` / `TRELLIS_CHANNEL_ROOT` | `/Users/x` → `-Users-x`, backslash/CJK/spaces/`#` → `-`, idempotent; env redirects root |
| Scope collision | `_global` + project: unscoped write throws before append; `--scope global` succeeds |
| Thread reducer / cursor / rename / pretty | `opened`+`comment`+`status` reduce fields + `lastSeq`; pretty shows hint/description/context; rename rejects conflict, resolves alias chain, preserves pre-rename & late old-key events + context |
| `matchesEventFilter` / `parseCsv` | shared matching across `messages` & `watchEvents`; CSV trims & drops empties |
| `post` / `context` / metadata | `post` on chat leaves `events.jsonl` untouched; abs file OK, rel/empty raw rejected; `linkedContext` normalized; channel context add/delete, title set/clear, legacy `type:"thread"` → `"chat"` |
| `migrateLegacyChannels` | flat dir → `_legacy/<name>/`; marker/`_legacy`/`_default` skipped; idempotent |
| `selectExistingChannelProject` | current bucket, unique cross-bucket (side-effect-free; never mutates `TRELLIS_CHANNEL_PROJECT`), ≥2 ambiguous, missing (names current bucket) |
| `appendEvent` / `.seq` / `withLock` | parallel appends strictly 1..N; missing/non-int/low/high `.seq` repair; dead-pid lock recovers |
| `watchEvents` & `to` filter | default EOF, `fromStart` byte 0, `sinceSeq` skips `<= N`; missing `to` passes, mismatch rejects, `to="exclusive"` requires explicit `to` |
| Spawn-fail / happy turn / cold exit / kill | ENOENT → `[create, error]`, supervisor exits, pid gone; happy `create → spawned → message(to) → ...progress... → message(by:worker) → done`; direct child kill synthesizes `by=workerName, synthesized:true`; `kill` emits `killed{reason:"explicit-kill", signal:"SIGTERM"}`, gone <6s |
| Codex delta metadata | `item/started` cached; deltas keep `text_delta`, add `kind` + `stream_id`, separate `final_answer`/`commentary` |
| `markTerminalEmitted` race | concurrent `done` + `exit` emits one terminal |
| `wait --all` / `run` / `--ephemeral` | `--all` wakes on both `done`, times out 124 listing missing; `run` removes on success, keeps on failure; `list` hides ephemerals w/ footer, `--all` marks `*`, `prune --ephemeral` targeted, >1 flag throws |
| Security | `--file /etc/passwd` skipped+warned; `assertSafeName`/`channelDir` reject `..`/`.`/`../x`/`a/b`/`a\b` (both `core` & `cli` `paths.ts`); `--agent ../../evil` throws; `__proto__` dropped; `safeIdentifier` strips control chars |

---

## Wrong vs Correct

1. **Terminal claim**: call `shutdown.markTerminalEmitted()` synchronously BEFORE `await appendEvent({kind:"done"|"error"})` (else `finalizeOnExit` races and synthesizes a duplicate).
2. **Post-spawn error ordering**: call `shutdown.claim("crash")`, `await appendEvent({kind:"error"})`, THEN `await shutdown.request("SIGTERM", "crash")` (guard `if (spawnFailed) return`).
3. **Kill ladder liveness**: check `child.exitCode === null && child.signalCode === null`, never `!child.killed`.
4. **Cross-cwd addressing**: call `resolveExistingChannelRef(name)` (side-effect-free; never mutates `TRELLIS_CHANNEL_PROJECT`) and pass `ref.project` explicitly to `channelDir`/`eventsPath`/`watchEvents`/`appendEvent`/`workerFile`.
5. **Synthesized author**: use `by: workerName`, never `` `supervisor:${workerName}` ``, so `wait --from <worker>` wakes. (For dead-supervisor `kill.ts` recovery and `reconcileWorkerLiveness`, `by: supervisor:<worker>` with `synthesized: true` marks the worker terminal; `channelRun` watches `startSeq`/`sinceSeq` from before spawn/send and accepts `workerName`, `supervisor:<worker>`, and `cli:kill` matching `worker === workerName`.)
6. **Forum vs chat**: `post` is forum-only; `send` rejects `--thread`.

## Layout & Out of Scope

`packages/cli/src/commands/channel/`: `index.ts`, `create.ts`, `spawn.ts`, `send.ts`, `wait.ts`, `messages.ts`, `threads.ts`, `list.ts`, `rm.ts`, `kill.ts`, `run.ts`, `supervisor.ts`, `supervisor/shutdown.ts`, `supervisor/stdout.ts`, `supervisor/inbox.ts`, `supervisor/idle.ts`, `guard.ts`, `adapters/index.ts`, `adapters/types.ts`, `adapters/claude.ts`, `adapters/codex.ts`, `store/paths.ts`, `store/events.ts`, `store/schema.ts`, `store/filter.ts`, `store/thread-state.ts`, `store/lock.ts`, `store/watch.ts`, `context-loader.ts`, `agent-loader.ts`.

Out of scope: `StorageAdapter` abstraction, `events.jsonl` rotation (>100MB / >100k events), `origin`/`meta` attribution expansion, GUI frontend.
