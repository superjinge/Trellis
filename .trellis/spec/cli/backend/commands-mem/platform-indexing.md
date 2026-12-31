# `tl mem` — Platform Indexing & Adapter Contracts

## Platform indexing

Each platform adapter lives in `packages/core/src/mem/adapters/` and exports
three functions:

| Platform | `*ListSessions(f)`                                   | `*ExtractDialogue(s)`     | `*Search(s, kw)`                                  |
| -------- | ---------------------------------------------------- | ------------------------- | ------------------------------------------------- |
| Claude   | `core/mem/adapters/claude.ts:claudeListSessions`     | `claudeExtractDialogue`   | `claudeSearch`                                    |
| Codex    | `core/mem/adapters/codex.ts:codexListSessions`       | `codexExtractDialogue`    | `codexSearch`                                     |
| Devin    | `core/mem/adapters/devin.ts:devinListSessions`       | `devinExtractDialogue`    | `devinSearch`                                     |
| OpenCode | `core/mem/adapters/opencode.ts:opencodeListSessions` | `opencodeExtractDialogue` | `opencodeSearch` (degraded no-op in 0.6.0-beta.4) |
| Pi       | `core/mem/adapters/pi.ts:piListSessions`             | `piExtractDialogue`       | `piSearch`                                        |
| ZCode    | `core/mem/adapters/zcode.ts:zcodeListSessions`       | `zcodeExtractDialogue`    | `zcodeSearch`                                     |

`core/mem/sessions.ts:listAll` fans out to the platform list functions and
merges results sorted by `updated ?? created` descending; the same module's
`extractDialogue` / `searchSession` helpers dispatch on `s.platform`.

### Claude Code

- **Layout**: `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`. The cwd is
  sanitized as `cwd.replace(/[/_]/g, "-")`. When `--cwd` is set, `mem` resolves
  the single project directory directly; otherwise it walks every project dir.
- **Index**: when present, `<projectDir>/sessions-index.json` provides
  `cwd / created / title` per session id, saving a JSONL scan. Missing fields
  fall back to scanning the first 100 events (`findInJsonl`) for a `cwd`, then
  the very first event (`readJsonlFirst`) for a creation timestamp.
- **Updated**: `fs.statSync(filePath).mtime`.
- **Cleaning** (`core/mem/adapters/claude.ts:claudeExtractDialogue`):
  - User turns: `type === "user"` AND `message.role === "user"` AND
    `content` is a string (Array content = tool_result, dropped).
  - Assistant turns: `type === "assistant"` AND `message.role === "assistant"`
    AND `content` is array of blocks; only `block.type === "text"` blocks kept.
    `thinking` and `tool_use` blocks dropped wholesale.
  - **Compaction**: when a `user` event has `isCompactSummary === true`, all
    pre-compact turns are discarded and replaced with a single synthetic
    `[compact summary]\n<text>` user turn.

### Codex

- **Layout**: `~/.codex/sessions/**/rollout-<YYYY-MM-DDTHH-MM-SS>-<id>.jsonl`.
  `core/mem/internal/paths.ts:walkDir` recurses lazily via a stack-based generator.
- **Filename timestamp**: parsed by regex
  `/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-(.+)$/` and converted to ISO
  by replacing `T??-??-??` with `T??:??:??Z`. Used as fallback `created` if the
  first event lacks `timestamp`.
- **Metadata**: read from the first JSONL event's `payload` (id, cwd).
- **Cleaning** (`core/mem/adapters/codex.ts:codexExtractDialogue`):
  - Real turns: top-level event with `payload.type === "message"` and
    `payload.role` parseable to `user` / `assistant` (drops `developer` /
    `system`).
  - Each `payload.content[]` part is kept iff `type` is `input_text` or
    `output_text`. Other types ignored.
  - **Compaction**: a top-level `type: "compacted"` event carries
    `payload.replacement_history[]` — each item with `type === "message"`
    becomes a synthetic `[compact]\n<text>` turn, and prior turns are
    discarded.

### Pi Agent

#### 1. Scope / Trigger

Adding or changing Pi support means editing the zero-dependency adapter at
`core/mem/adapters/pi.ts`, the explicit dispatchers in `core/mem/sessions.ts`,
project aggregation in `core/mem/projects.ts`, and CLI platform validation/help
in `commands/mem.ts`.

#### 2. Signatures

The Pi adapter exports the same platform functions as the other adapters plus
its phase collector:

```ts
export function piListSessions(f: MemFilter): MemSessionInfo[];
export function piExtractDialogue(s: MemSessionInfo): DialogueTurn[];
export function piSearch(s: MemSessionInfo, kw: string): SearchHit;
export function collectPiTurnsAndEvents(s: MemSessionInfo): {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
};
```

#### 3. Contracts

- **Roots**: inspect the default root under
  `~/.pi/agent/sessions/--<encoded-cwd>--/`, `PI_CODING_AGENT_DIR`,
  `PI_CODING_AGENT_SESSION_DIR`, global `~/.pi/agent/settings.json`, and the
  scoped project's `.pi/settings.json`. Resolve relative `sessionDir` values
  from the directory containing their settings file, matching Pi's settings
  contract. Custom session dirs contain direct `.jsonl` files and must be
  filtered by the header `cwd`.
- **Metadata**: the first row must be a `type: "session"` header. Emit
  `platform: "pi"`, `id`, `cwd`, `created`, `updated`, `filePath`, and optional
  `title` from the latest `session_info.name`. Do not use the first user
  message as a title.
- **Active branch**: Pi JSONL is tree-shaped. Build `id -> entry`, choose the
  last non-header entry in file order as the active leaf, then walk `parentId`
  to root. Never scan all rows linearly for dialogue/search.
- **Compaction**: if the active path contains compactions, use the latest one:
  emit `[compact summary]` first, then entries from `firstKeptEntryId` up to the
  compaction entry, then entries after compaction. Discard older pre-compaction
  entries and their `task.py` boundary events.
- **Cleaning**: keep user text, assistant `text` blocks, `custom_message` text,
  `[branch summary]`, and `[compact summary]`. Drop thinking, tool results,
  bash output, image payloads, and tool-call arguments from dialogue.
- **Phase signals**: collect `task.py create|start` from assistant `toolCall`
  blocks where `name` is `bash` or `shell` and `arguments.command` is a string,
  and from `message.role === "bashExecution"` with string `command`.

#### 4. Validation & Error Matrix

| Condition                                            | Required behavior                                   |
| ---------------------------------------------------- | --------------------------------------------------- |
| Missing Pi roots                                     | Return `[]` silently                                |
| Malformed JSONL row or unknown entry type            | Skip silently                                       |
| Header has unknown cwd under `--cwd` scope           | Drop the session                                    |
| Abandoned branch contains matching text              | `search` / `extract` must not include it            |
| Discarded pre-compaction text contains matching text | `search` / `extract` must not include it            |
| `--phase brainstorm` has no Pi `task.py` boundary    | Shared no-boundary warning + full dialogue fallback |
| `--phase implement` has no Pi `task.py` boundary     | Shared no-boundary warning + empty result           |

#### 5. Good/Base/Bad Cases

- Good: `trellis mem search kw --platform pi --cwd /repo` searches only the
  cleaned active branch for `/repo`, with compaction already applied.
- Base: `trellis mem list --platform pi --json` returns metadata rows with the
  latest session name when `/name` or `--name` was used.
- Bad: a linear scan over every Pi row leaks `/tree` abandoned branches and old
  pre-compaction history into search results.

#### 6. Tests Required

- Core adapter fixtures for listing, title, settings/custom root, cleaned
  extraction, active branch, compaction, and search.
- Core phase fixtures for assistant `toolCall` and `bashExecution` boundaries,
  including compaction dropping stale events.
- Public API tests for `platform: "pi"`, `readMemContext`,
  `extractMemDialogue(... phase: "brainstorm")`, and `listMemProjects().by_platform.pi`.
- CLI tests for `--platform pi`, JSON list/search/context/extract output, and
  help text.

#### 7. Wrong vs Correct

Wrong — linear scan leaks inactive history:

```ts
readJsonl(file, (entry) => {
  if (entry.type === "message") turns.push(turnFromMessage(entry.message));
});
```

Correct — resolve the active path first, then clean:

```ts
const path = walkParentIdsFromLastLeaf(entries);
const effective = applyLatestPiCompaction(path);
for (const entry of effective) addCleanTurnAndTaskEvents(entry);
```

### ZCode

- **Layout**: one shared SQLite database at `~/.zcode/cli/db/db.sqlite` with
  `session`, `message`, and `part` tables. Recent commits may exist only in the
  sibling WAL.
- **Snapshot safety**: the zero-dependency reader double-reads the WAL-index
  header, fixes the committed end mark at `mxFrame`, validates WAL header/frame
  cumulative checksums, and retries when main/WAL/shm changes during capture.
- **Single-session memory**: extract/context traverse `message` and `part` with
  predicates and retain only rows belonging to the requested session. Search
  prepares one whole-db store for the command and releases it in `finally`.
- **Degradation**: missing storage means no sessions. Corrupt files, unstable
  WAL snapshots, or missing required tables/columns produce empty ZCode output
  plus one structured `zcode-db-unreadable` warning; core never prints it.
- **Cleaning/phase**: text parts become user/assistant turns; compaction starts
  the effective dialogue at the latest summary; Bash tool parts provide
  `task.py create|start` boundaries.

### Devin CLI (Cognition terminal agent)

Reads `~/.local/share/devin/cli/sessions.db` (WAL SQLite; Windows
`%APPDATA%\devin\cli\sessions.db`; `DEVIN_DB_PATH` override) through the same
zero-dependency parser as ZCode / OpenCode. This is **not** `trellis init
--devin` (Devin Desktop / former Windsurf Cascade) and **not** Factory Droid.

- **Sessions**: `sessions` table; skip `hidden != 0`. cwd is
  `working_directory`; timestamps are Unix seconds.
- **Dialogue**: `message_nodes` is a forest. Walk `parent_node_id` from
  `main_chain_id` so revert/fork side branches are dropped. A missing
  `main_chain_id` column is a schema warning; a null/unknown tip yields an
  empty chain plus `devin-main-chain-missing` (never `max(node_id)`, which
  is often an abandoned fork). `parent_node_id` is required. Keep
  `role=user` with `metadata.is_user_input === true` and
  `role=assistant` `content` strings; drop `tool` / `system` / `thinking`.
- **Compaction**: `system` nodes with `metadata.extensions["devin-rs/summary"]`
  become a boundary marker; pre-compact turns stay in the pool.
- **Phase**: assistant `tool_calls` named `exec` feed `parseTaskPyCommandsAll`.
- **Memory**: `scanTable` predicates keep slim `{nodeId,parent,role,text,exec}`
  records and return false so raw `chat_message` JSON (hundreds of MB) is
  never retained. Search prepares one whole-db store and releases it in
  `finally`.
- **Degradation**: missing db → no sessions. Corrupt / unstable / schema-
  mismatched db → empty output plus one `devin-db-unreadable` /
  `devin-db-snapshot-unstable` / `devin-db-schema-unsupported` warning.
- **Out of v1**: Devin Cloud, Desktop Cascade, `transcripts/*.json`,
  `--include-children` (local `subagent_heads` is unused).

### OpenCode (reader unavailable as of 0.6.0-beta.4+)

In 0.6.0-beta.3 a SQLite-backed reader was added for OpenCode 1.2+
(which migrated from JSON tree to `~/.local/share/opencode/opencode.db`).
That release relied on a `better-sqlite3` native dependency that broke
installation on Windows + restricted networks (China, corporate
firewalls): `prebuild-install` timed out fetching binaries, the fallback
`node-gyp` rebuild required VS2017+ build tools, and `trellis` failed to
install at all on machines that did not have a C toolchain. 0.6.0-beta.4
reverted the dependency. See `quality-guidelines.md` "Native dependency
policy" for the broader rule.

Current behavior:

- `opencodeListSessions` returns `[]`.
- `opencodeExtractDialogue` returns `[]`.
- `opencodeSearch` returns an empty hit.
- All three call `warnOpencodeUnavailable()` which writes one stderr line
  per process (cached via module-level flag).

Re-enabling OpenCode requires an install-resilient backend. Acceptable
options, ordered by preference:

1. **Pure-JS / WASM** — `sql.js` bundled WASM. No native build, identical
   bytes on every platform, slightly higher memory cost.
2. **Shell-out** — invoke the user's system `sqlite3` CLI when present;
   skip OpenCode with a clear message when absent. No native build, zero
   bundle cost, depends on host.
3. **`node:sqlite`** — once it graduates from experimental in Node LTS.
   Native but ships with the runtime, no install-time compile.
4. **`optionalDependencies` + soft-degrade** — only as a last resort, and
   only if the soft-degrade path matches today's "empty list + one-shot
   warning" UX exactly so a missing dep does not regress install reliability.

See follow-up task notes.

### `SessionInfo` contract

Every list function emits items conforming to the `MemSessionInfo` type
(`core/mem/types.ts`):

| Field       | Required      | Source                                                                                                                                                  |
| ----------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `platform`  | yes           | `claude` / `codex` / `devin` / `grok` / `opencode` / `pi` / `zcode`                                                                                    |
| `id`        | yes           | platform session id                                                                                                                                     |
| `title`     | optional      | Claude index `title`, OpenCode `title`, Devin `sessions.title`, Pi latest `session_info.name`; Codex has no title                                       |
| `cwd`       | optional      | OpenCode `directory`, Claude index/event `cwd`, Codex first-event `payload.cwd`, Pi session header `cwd`, Devin `working_directory`                     |
| `created`   | optional ISO  | first-event/header timestamp; Codex falls back to filename timestamp                                                                                    |
| `updated`   | optional ISO  | `fs.statSync(file).mtime` for Claude/Codex fallback; Pi prefers latest user/assistant activity and falls back to mtime; OpenCode `session.time_updated` |
| `filePath`  | yes           | absolute path to the session's primary file (OpenCode: shared `opencode.db`)                                                                            |
| `parent_id` | OpenCode only | sub-agent linkage from `session.parent_id`; Pi `parentSession` is fork/clone source metadata and must not participate in `--include-children`           |

---


### Antigravity `conversation_parents` & Pi Title/Empty-Session Contracts (2026-12-31)

- **Antigravity (`packages/core/src/mem/adapters/antigravity.ts`)**: `readSummaryCatalog` merges
  `conversation_parents (conversation_id, parent_id)` (`WITHOUT ROWID` table, guarding `parentId !== childId`)
  into the catalog so subagents missing from `conversation_summaries` are still filtered out. `sqlite-readonly.ts`
  walks `0x02`/`0x0a` index b-trees strictly when the trailing table options after stripping SQL comments/literals
  declare `WITHOUT ROWID`, reorders columns to PK-first order (`PRIMARY KEY` declaration order followed by
  remaining columns), and bounds cell payload/overflow reads with `SqliteParseError`.
- **Pi (`packages/core/src/mem/adapters/pi.ts`)**: `piListSessions` pre-filters by `f.since` mtime, keeps the
  latest non-empty `session_info.name` (empty names do not wipe an earlier title), derives a codepoint-safe
  fallback title from the first non-bootstrap user message (first non-empty line, max 80 codepoints), skips
  `buildTurn` once `hasDialogue && fallbackTitle` are populated, and skips sessions with zero dialogue turns.
