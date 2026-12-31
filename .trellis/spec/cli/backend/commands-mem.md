# `tl mem` — Cross-Platform AI Session Memory

How Trellis indexes, searches, and extracts dialogue from on-disk session files
written by Claude Code, Codex, Devin CLI, OpenCode, Pi Agent, and ZCode.

The retrieval engine lives in `@mindfoldhq/trellis-core/mem` (`packages/core/src/mem/`);
`packages/cli/src/commands/mem.ts` is a thin CLI wrapper over it. See "Package
boundary" below before "Subcommand surface".

---

## Overview

`tl mem` is an offline reader over **local AI session stores**. It does not
attach to running CLIs or talk to any remote service — it parses the files those
CLIs already drop on disk:

| Platform    | Session root                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------- |
| Claude Code | `~/.claude/projects/<sanitized-cwd>/<id>.jsonl`                                                    |
| Codex       | `~/.codex/sessions/**/rollout-<ts>-<id>.jsonl`                                                     |
| Devin CLI   | `~/.local/share/devin/cli/sessions.db` (Cognition terminal agent; `$XDG_DATA_HOME` / `%APPDATA%\devin\cli`; `DEVIN_DB_PATH` override). Not `trellis init --devin` (Desktop / Cascade) and not Factory Droid. |
| OpenCode    | `~/.local/share/opencode/opencode.db` (SQLite, zero-dependency reader)                             |
| Pi Agent    | `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl` or env/settings custom session dir |
| ZCode       | `~/.zcode/cli/db/db.sqlite` plus active `db.sqlite-wal` / `db.sqlite-shm` files                    |

For every session, `mem` can: list metadata (id / cwd / time), grep cleaned
dialogue across all of them, drill into a single session for a token-budgeted
context window around hits, or dump full cleaned dialogue. The cleaned form
strips Trellis / platform injection tags so search hits aren't dominated by
session-start preamble.

The retrieval domain does **not** depend on the rest of the Trellis runtime (no
`configurators/`, no Python scripts) and does **not** depend on the CLI: it uses
only `node:fs / node:path / node:os` and is free of `zod`, `console.*`, and
`process.exit`. The CLI exposes it through a single `runMem(args)` entry point
invoked from the `tl` Commander wire.

> **Audience for this spec**: contributors extending `mem` — adding new
> platforms, new subcommands, or new flags. The goal is to keep the cleaning
> pipeline, filtering semantics, and ranking heuristics consistent across
> platforms when changes are made.

---

## Package boundary

`mem` is split between `@mindfoldhq/trellis-core` and the CLI. See
`trellis-core-sdk.md` for the general rule; the `mem`-specific split:

**Core owns** (`packages/core/src/mem/`, public surface at the
`@mindfoldhq/trellis-core/mem` subpath — **not** the root barrel):

- persisted-session readers / adapters for Claude Code, Codex, Devin CLI, OpenCode, Pi,
  and ZCode (`adapters/{claude,codex,devin,opencode,pi,zcode}.ts`)
- search, relevance scoring, excerpt selection (`search.ts`)
- dialogue cleaning (`dialogue.ts`), filtering (`filter.ts`)
- dialogue-context extraction (`context.ts`), brainstorm-phase slicing
  (`phase.ts`), project aggregation (`projects.ts`)
- the orchestration API: `listMemSessions`, `searchMemSessions`,
  `readMemContext`, `extractMemDialogue`, `listMemProjects`, plus their
  input/output types and `MemSessionNotFoundError`
- low-level JSONL / path helpers under `packages/core/src/mem/internal/`
  (private — the CLI must not deep-import them)

**CLI owns** (`packages/cli/src/commands/mem.ts`):

- `runMem`, argv parsing (`parseArgv`), and CLI flag → `MemFilter` translation
- terminal rendering: `printSessions`, `shortDate`, `shortPath`, row formatting
- `--json` output shaping (preserving the stable JSON field names)
- the OpenCode-unavailable stderr notice (`warnOpencodeUnavailable`)
- `process.exit` codes and `die`

The CLI imports core through the public subpath only:

```ts
import { searchMemSessions } from "@mindfoldhq/trellis-core/mem";
```

Core search/context/extract results carry a `warnings` array. List/projects
preserve their array return types and accept an optional `onWarning` sink. The
CLI decides how to print warnings and what exit code to use; core never prints
or exits.

---

## Subcommand surface

Entry point: `commands/mem.ts:runMem` dispatches on `argv.cmd` after
`commands/mem.ts:parseArgv`, then calls the matching core `@mindfoldhq/trellis-core/mem`
API and renders the result. The cross-cutting `--platform / --since / --until /
--cwd / --global / --limit` flags are parsed by the CLI and translated into a
core `MemFilter`.

| Subcommand               | Function                      | Purpose                                                                                                                                                                                   |
| ------------------------ | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`                   | `commands/mem.ts:cmdList`     | List session metadata sorted by recency, capped at `--limit` (default 50). Default subcommand when none given.                                                                            |
| `search <kw>`            | `commands/mem.ts:cmdSearch`   | Multi-token AND grep over cleaned dialogue across all matching sessions; ranks by weighted relevance score; emits per-session excerpts.                                                   |
| `context <id>`           | `commands/mem.ts:cmdContext`  | Drill-down on a single session: top-N hit turns + N turns of context on either side, char-budgeted. With no `--grep`, returns the first N turns (session opening).                        |
| `extract <id>`           | `commands/mem.ts:cmdExtract`  | Dump full cleaned dialogue for one session; `--grep` filters turns by AND-substring.                                                                                                      |
| `projects`               | `commands/mem.ts:cmdProjects` | Aggregate distinct cwds across platforms with last-active timestamp + per-platform counts. AI uses this as a directory of "门牌号" (project paths) before picking a `--cwd` for `search`. |
| `help` / `--help` / `-h` | `commands/mem.ts:cmdHelp`     | Print full flag reference.                                                                                                                                                                |

### Flags

Cross-cutting (`buildFilter`):

| Flag                                          | Default         | Notes                                                                                                                                                                |
| --------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--platform claude\|codex\|devin\|grok\|opencode\|pi\|zcode\|all` | `all` | Validated by the CLI against the `MemSourceFilter` union (hand-written guard, no zod). Unknown value → exit 2. `devin` is Cognition Devin CLI, not `trellis init --devin`. |
| `--since YYYY-MM-DD`                          | none            | Inclusive lower bound. Parsed by `new Date(value)`; invalid → exit 2.                                                                                                |
| `--until YYYY-MM-DD`                          | none            | Inclusive upper bound; parser appends `T23:59:59.999Z` so a date string covers the whole UTC day.                                                                    |
| `--cwd <path>`                                | `process.cwd()` | Project scope. Resolved with `path.resolve`. Combined with `--global` → `--global` wins.                                                                             |
| `--global`                                    | off             | Drops cwd scoping (`f.cwd = undefined`).                                                                                                                             |
| `--limit N`                                   | `50`            | Cap on output rows. Internally bumped to `1_000_000` for `search` candidate gathering and `findSessionById` so the limit only controls _display_, not search recall. |

Subcommand-specific:

| Flag                 | Subcommands          | Default               | Notes                                                                                                                                                              |
| -------------------- | -------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--grep KW`          | `extract`, `context` | none                  | Multi-token AND. `extract` filters turns by substring; `context` ranks turns and shows top hits. Required-non-empty for `context --grep`.                          |
| `--turns N`          | `context`            | `3`                   | Number of hit turns to surface.                                                                                                                                    |
| `--around M`         | `context`            | `1`                   | Turns of context on either side of each hit; deduped via `Set`.                                                                                                    |
| `--max-chars N`      | `context`            | `6000` (~1500 tokens) | Total char budget. Per-turn cap is `floor(N/2)`; turns exceeding it are head-truncated with `…[+X chars]`.                                                         |
| `--include-children` | `search`, `context`  | off                   | Merge OpenCode sub-agent descendants into parent before search/context (only OpenCode populates `parent_id`). No-op in 0.6.0-beta.4 (OpenCode reader unavailable). |
| `--json`             | all                  | off                   | Machine-readable output for AI consumption.                                                                                                                        |

---

## Split Topic Specs

- [Platform Indexing & Adapter Contracts (incl. Antigravity & Pi)](./commands-mem/platform-indexing.md)
- [Filtering, Cleaning Pipeline, Search Scoring & Known Gaps](./commands-mem/search-and-filtering.md)
- [Phase Slicing (`--phase`)](./commands-mem/phase-slicing.md)
- [Common Pitfalls, Validation, Output, Tests & Public API](./commands-mem/pitfalls-and-tests.md)
