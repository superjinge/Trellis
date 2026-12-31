# `tl mem` — Platform Indexing & Adapter Contracts

## Adapters Overview

Each adapter in `packages/core/src/mem/adapters/{claude,codex,devin,opencode,pi,zcode}.ts` exports `<p>ListSessions(f)`, `<p>ExtractDialogue(s)`, `<p>Search(s, kw)`. `core/mem/sessions.ts:listAll` fans out and sorts by `updated ?? created` descending; `extractDialogue` / `searchSession` dispatch on `s.platform`.

### Claude Code (`adapters/claude.ts`)
- **Layout**: `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl` (`cwd.replace(/[/_]/g, "-")`). Uses `<projectDir>/sessions-index.json` when present; missing fields fall back to `findInJsonl` (first 100 events for `cwd`) and `readJsonlFirst` (creation ts). `updated` = file `mtime`.
- **Cleaning**: user turns require `type === "user" && message.role === "user" && typeof content === "string"` (array `tool_result` dropped). Assistant turns keep only `block.type === "text"` (drop `thinking`, `tool_use`). `isCompactSummary === true` resets prior turns and inserts `[compact summary]\n<text>`.

### Codex (`adapters/codex.ts`)
- **Layout**: `~/.codex/sessions/**/rollout-<YYYY-MM-DDTHH-MM-SS>-<id>.jsonl` via lazy `walkDir`. Filename regex `/^rollout-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-(.+)$/` provides ISO fallback `created`. Metadata from first event `payload` (`id`, `cwd`).
- **Cleaning**: keep `payload.type === "message"` with role `user`/`assistant` (drop `developer`/`system`) and `content[]` types `input_text`/`output_text`. Top-level `type: "compacted"` resets prior turns and turns each `payload.replacement_history[]` message into `[compact]\n<text>`.

### Pi Agent (`adapters/pi.ts`)
Also exports `collectPiTurnsAndEvents(s): { turns: DialogueTurn[]; events: TaskPyEvent[] }`.
- **Roots**: `~/.pi/agent/sessions/--<encoded-cwd>--/`, `PI_CODING_AGENT_DIR`, `PI_CODING_AGENT_SESSION_DIR`, global `~/.pi/agent/settings.json`, and project `.pi/settings.json` (resolve relative `sessionDir` from the settings file's dir). Filter custom dirs' direct `.jsonl` files by header `cwd`.
- **Metadata**: first row must be `type: "session"`. `piListSessions` pre-filters by `f.since` mtime, keeps latest non-empty `session_info.name` (empty names do NOT wipe earlier title), derives a codepoint-safe fallback title from the first non-bootstrap user message (first non-empty line, max 80 codepoints), skips `buildTurn` once `hasDialogue && fallbackTitle` are set, and drops sessions with zero dialogue turns. `updated` prefers latest user/assistant activity over mtime.
- **Active branch (CRITICAL)**: Pi JSONL is a tree. Build `id → entry`, pick last non-header entry as active leaf, walk `parentId` to root. NEVER scan all rows linearly (leaks abandoned `/tree` branches and pre-compaction history).
- **Compaction**: apply latest compaction on active path — emit `[compact summary]`, then entries from `firstKeptEntryId` through compaction, then post-compaction entries; discard earlier entries and their `task.py` events.
- **Cleaning**: keep user text, assistant `text` blocks, `custom_message`, `[branch summary]`, `[compact summary]`. Drop thinking, tool results, bash output, images, tool-call args.
- **Phase signals**: assistant `toolCall` named `bash`/`shell` (`arguments.command`) and `message.role === "bashExecution"` (`command`).
- **Errors**: missing roots → `[]`; malformed/unknown row → skip silently; unknown `cwd` under `--cwd` → drop; no `task.py` boundary → shared warning (full dialogue for `brainstorm`, empty for `implement`).
- **Tests**: fixtures for list/title/settings roots/active branch/compaction/search/phase boundaries, public API (`readMemContext`, `extractMemDialogue`, `listMemProjects().by_platform.pi`), CLI `--platform pi` JSON & help.

### ZCode (`adapters/zcode.ts`)
- **Layout**: shared SQLite `~/.zcode/cli/db/db.sqlite` (`session`, `message`, `part` + sibling WAL).
- **Snapshot safety**: zero-dep reader double-reads WAL-index header, fixes `mxFrame`, validates WAL header/frame cumulative checksums, retries on concurrent mutation.
- **Memory & degradation**: extract/context filter `message`/`part` by predicate for target session only; search builds one whole-db store and releases in `finally`. Missing db → empty; corrupt/unstable/bad schema → empty + single `zcode-db-unreadable` warning (core never prints).
- **Cleaning/phase**: text parts → turns; compaction resets to latest summary; Bash tool parts supply `task.py create|start`.

### Devin CLI (`adapters/devin.ts`)
Reads `~/.local/share/devin/cli/sessions.db` (Windows `%APPDATA%\devin\cli\sessions.db`; `DEVIN_DB_PATH` override) via the zero-dep SQLite parser. NOT `trellis init --devin` (Desktop/Cascade) and NOT Factory Droid.
- **Sessions & dialogue**: `sessions` (skip `hidden != 0`, cwd=`working_directory`, Unix-second timestamps). `message_nodes` is a forest: walk `parent_node_id` from `main_chain_id` (NEVER `max(node_id)` — often an abandoned fork). `parent_node_id` required; missing `main_chain_id` column → schema warning; null/unknown tip → empty chain + `devin-main-chain-missing`. Keep `role=user` with `metadata.is_user_input === true` and `role=assistant` string `content`; drop `tool`/`system`/`thinking`.
- **Compaction & phase**: `system` nodes with `metadata.extensions["devin-rs/summary"]` mark boundary (pre-compact stays in pool); assistant `tool_calls` named `exec` feed `parseTaskPyCommandsAll`.
- **Memory & degradation**: `scanTable` predicates keep slim `{nodeId,parent,role,text,exec}` records (returning false so raw `chat_message` JSON isn't retained); search releases whole-db store in `finally`. Errors emit one of `devin-db-unreadable` / `devin-db-snapshot-unstable` / `devin-db-schema-unsupported`. Out of v1: Cloud, Desktop Cascade, `transcripts/*.json`, `--include-children`.

### Antigravity (`adapters/antigravity.ts` & `sqlite-readonly.ts`)
- `readSummaryCatalog` merges `conversation_parents (conversation_id, parent_id)` (`WITHOUT ROWID`, guarding `parentId !== childId`) so subagents absent from `conversation_summaries` are still filtered out.
- `sqlite-readonly.ts` walks `0x02`/`0x0a` index b-trees strictly when trailing table options (after stripping SQL comments/literals) declare `WITHOUT ROWID`, reorders columns to PK-first order, and bounds cell payload/overflow reads with `SqliteParseError`.

### OpenCode (Unavailable Since 0.6.0-beta.4)
`better-sqlite3` was reverted due to Windows/restricted-network install failures (see `quality-guidelines.md` Native dependency policy). `opencodeListSessions` / `opencodeExtractDialogue` return `[]`, `opencodeSearch` returns empty hit; all call `warnOpencodeUnavailable()` (one stderr line per process). Re-enabling requires, in preference order: (1) bundled WASM (`sql.js`), (2) system `sqlite3` shell-out, (3) `node:sqlite` once LTS-stable, (4) `optionalDependencies` + identical soft-degrade UX.

---

## `MemSessionInfo` Contract (`core/mem/types.ts`)

| Field | Req | Source |
|-------|-----|--------|
| `platform` | yes | `claude` / `codex` / `devin` / `grok` / `opencode` / `pi` / `zcode` |
| `id` | yes | platform session id |
| `title` | opt | Claude index, OpenCode, Devin `sessions.title`, Pi latest non-empty `session_info.name` / 80-cp fallback; Codex none |
| `cwd` | opt | OpenCode `directory`, Claude index/event, Codex first-event `payload.cwd`, Pi header, Devin `working_directory` |
| `created` | opt ISO | first-event/header ts; Codex filename ts fallback |
| `updated` | opt ISO | file `mtime` (Claude/Codex); Pi latest dialogue activity → mtime; OpenCode `time_updated` |
| `filePath` | yes | absolute primary file path (OpenCode: shared `opencode.db`) |
| `parent_id` | OpenCode only | `session.parent_id` (Pi `parentSession` is fork metadata — must NOT enter `--include-children`) |
