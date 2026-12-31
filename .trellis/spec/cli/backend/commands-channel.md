# `trellis channel` — Multi-Agent Collaboration Runtime (Code Spec)

Executable contracts for `packages/cli/src/commands/channel/`. Read this
before editing any file under that path. Trigger qualifies for mandatory
code-spec depth (new command surface + cross-layer event contract + infra
integration via env wiring and storage layout).

---

## 1. Scope / Trigger

| Trigger | Why this requires code-spec depth |
|---------|------------------------------------|
| New top-level `channel` command tree (14 subcommands) | New CLI surface — signatures must be locked |
| Event-stream protocol (events.jsonl, fixed kind taxonomy) | Cross-component contract: workers, supervisor, CLI all parse the same payloads |
| Per-worker subprocess supervision (claude / codex) | Infra integration: process lifecycle + signal handling |
| Disk layout migration (legacy flat → project buckets) | Infra: irreversible filesystem move + cross-tool path conventions (claude code parity) |
| Worker provider plugin (`WorkerAdapter`) | Extension contract: future providers depend on shape stability |
| Env wiring (`TRELLIS_CHANNEL_ROOT/PROJECT/AS`) | Cross-process configuration |

### Current Core / CLI Boundary

`@mindfoldhq/trellis-core/channel` owns reusable channel domain behavior:
event schemas, reducers, durable mutation APIs, idempotency, worker registry,
inbox policy, and public SDK contracts.

`packages/cli/src/commands/channel/store/*` still exists and is current code,
not dead code. Some files are thin re-export / compatibility modules over core
(`schema.ts`, `filter.ts`, `thread-state.ts`, and `events.ts` `appendEvent` /
`readLastSeq`). Others remain CLI-local runtime primitives for supervisor /
spawn / kill / wait paths during the supervisor migration (`paths.ts`,
`lock.ts`, `watch.ts`, plus the full-file `readChannelEvents` in `events.ts`).
Do not delete these wrappers until their callers have moved to core APIs.

Sequence allocation belongs to core. A torn JSONL tail (no trailing newline)
is truncated to the last complete line before the next append; `seq` continues
from the last parseable record rather than resetting to 1
(`truncateIncompleteTail` + `reconcileSeq`). Complete but unparseable lines
are left intact. New reusable behavior belongs in core; CLI-local files should
only handle terminal UX, process supervision, pid/cursor sidecars, and
migration glue.

---

## Split Topic Specs

- [Signatures](./commands-channel/signatures.md)
- [Contracts: Events, Durable Idempotency & Worker OOM Guard](./commands-channel/contracts-events-and-oom.md)
- [Contracts: Codex Progress Stream, Storage Layout & Env Wiring](./commands-channel/contracts-codex-and-layout.md)
- [Validation Matrix, Tests, Wrong vs Correct & File Reference](./commands-channel/validation-tests-and-patterns.md)
