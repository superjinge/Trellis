# `tl mem` — Cross-Platform AI Session Memory

Offline reader that indexes, searches, and extracts cleaned dialogue (stripping Trellis/platform injection tags) from local AI session stores. Retrieval lives in `@mindfoldhq/trellis-core/mem` (`packages/core/src/mem/`); `packages/cli/src/commands/mem.ts` is a thin CLI wrapper (`runMem`).

## Local Session Stores

| Platform | Session root |
|---|---|
| Claude Code | `~/.claude/projects/<sanitized-cwd>/<id>.jsonl` |
| Codex | `~/.codex/sessions/**/rollout-<ts>-<id>.jsonl` |
| Devin CLI | `~/.local/share/devin/cli/sessions.db` (`$XDG_DATA_HOME` / `%APPDATA%\devin\cli`; `DEVIN_DB_PATH` override). Cognition terminal agent — **not** `trellis init --devin` (Desktop/Cascade) or Factory Droid |
| OpenCode | `~/.local/share/opencode/opencode.db` (zero-dependency SQLite reader) |
| Pi Agent | `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl` (or env/settings custom dir) |
| ZCode | `~/.zcode/cli/db/db.sqlite` plus active `db.sqlite-wal` / `db.sqlite-shm` |

No network access, no attachment to running CLIs, no dependency on `configurators/` or Python scripts.

## Package Boundary

See `trellis-core-sdk.md` for general rules. For `mem`:

- **Core owns (`@mindfoldhq/trellis-core/mem` subpath — NOT root barrel):** adapters (`adapters/{claude,codex,devin,opencode,pi,zcode}.ts`), `search.ts`, `dialogue.ts`, `filter.ts`, `context.ts`, `phase.ts`, `projects.ts`, public API (`listMemSessions`, `searchMemSessions`, `readMemContext`, `extractMemDialogue`, `listMemProjects`, types, `MemSessionNotFoundError`). Uses only `node:fs`/`node:path`/`node:os` — no `zod`, `console.*`, or `process.exit`. `packages/core/src/mem/internal/` is private (never deep-import from CLI).
- **CLI owns (`packages/cli/src/commands/mem.ts`):** `runMem`, `parseArgv`, flag → `MemFilter` translation, terminal rendering (`printSessions`, `shortDate`, `shortPath`), stable `--json` output shaping, `warnOpencodeUnavailable`, exit codes / `die`.
- **Warnings:** search/context/extract return a `warnings` array; list/projects accept an optional `onWarning` sink. CLI owns printing and exit codes.

## Subcommand Surface & Flags

Entry: `commands/mem.ts:runMem` dispatches after `parseArgv`.

| Subcommand | Handler | Purpose |
|---|---|---|
| `list` | `cmdList` | Default subcommand; session metadata sorted by recency (`--limit`, default 50) |
| `search <kw>` | `cmdSearch` | Multi-token AND grep over cleaned dialogue; weighted relevance ranking + excerpts |
| `context <id>` | `cmdContext` | Single-session drill-down: top-N hit turns + surrounding context, char-budgeted (opening N turns if no `--grep`) |
| `extract <id>` | `cmdExtract` | Full cleaned dialogue dump; optional `--grep` AND-substring turn filter |
| `projects` | `cmdProjects` | Distinct cwds with last-active timestamp and per-platform counts |
| `help` / `--help` / `-h` | `cmdHelp` | Print flag reference |

Cross-cutting flags (`buildFilter`):

| Flag | Default | Notes |
|---|---|---|
| `--platform claude\|codex\|devin\|grok\|opencode\|pi\|zcode\|all` | `all` | Hand-written union guard; unknown → exit 2. `devin` = Cognition Devin CLI |
| `--since YYYY-MM-DD` | none | Inclusive lower bound (`new Date(value)`; invalid → exit 2) |
| `--until YYYY-MM-DD` | none | Inclusive upper bound (appends `T23:59:59.999Z` to cover full UTC day) |
| `--cwd <path>` | `process.cwd()` | `path.resolve`; overridden if `--global` is set |
| `--global` | off | Drops cwd filter (`f.cwd = undefined`) |
| `--limit N` | `50` | Display cap; bumped internally to `1_000_000` for `search` candidate gathering and `findSessionById` so recall is never truncated |

Subcommand flags:

| Flag | Subcommands | Default | Notes |
|---|---|---|---|
| `--grep KW` | `extract`, `context` | none | Multi-token AND; required non-empty for `context --grep` |
| `--turns N` | `context` | `3` | Hit turns to surface |
| `--around M` | `context` | `1` | Context turns on each side (deduped via `Set`) |
| `--max-chars N` | `context` | `6000` | Total char budget; per-turn cap `floor(N/2)` (head-truncated with `…[+X chars]`) |
| `--include-children` | `search`, `context` | off | Merge OpenCode sub-agent descendants via `parent_id` (no-op when OpenCode reader unavailable) |
| `--json` | all | off | Machine-readable output |

## Split Topic Specs

- [Platform Indexing & Adapter Contracts (incl. Antigravity & Pi)](./commands-mem/platform-indexing.md)
- [Filtering, Cleaning Pipeline, Search Scoring & Known Gaps](./commands-mem/search-and-filtering.md)
- [Phase Slicing (`--phase`)](./commands-mem/phase-slicing.md)
- [Common Pitfalls, Validation, Output, Tests & Public API](./commands-mem/pitfalls-and-tests.md)
