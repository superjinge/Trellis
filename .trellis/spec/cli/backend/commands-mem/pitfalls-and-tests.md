# `tl mem` — Common Pitfalls, Validation, Tests & Public API

## Common pitfalls

When extending or refactoring `mem.ts`:

### Single-point `inRange` for session list filtering

**Wrong**: `if (!inRange(created, f)) continue;` — drops cross-day sessions.
**Correct**: `if (!inRangeOverlap(created, updated, f)) continue;` — see
`core/mem/adapters/codex.ts:codexListSessions` for the canonical pattern.

### Short-circuiting on filename timestamp

**Wrong**: skip Codex sessions where `tsFromName < f.since` without reading the
file. **Correct**: stat the file for `updated` and apply `inRangeOverlap`.
Filename ts is creation time; `--since` filtering must consider the active
window.

### Bypassing `stripInjectionTags`

Adding raw turn text to `searchInDialogue` skips injection-tag removal and
inflates hit counts on every Trellis-using session. Always run text through
`stripInjectionTags` _before_ the bootstrap check, and pass the
post-strip text into `isBootstrapTurn` along with `originalLength` so the size
threshold is computed against the raw input.

### Mishandling compaction

Claude and Codex compaction events reset the `turns` array; Pi compaction first
rebuilds the effective active branch from the latest `compaction` entry. A
linear Pi scan is wrong because old entries remain on disk. The synthetic
markers (`[compact summary]` / `[compact]`) are intentional — they make
compaction visible to readers and surface correctly in `extract` output.

### Forgetting to advance `from` past the matched token

In `searchInDialogue`, `from = idx + tok.length` is required to avoid an
infinite loop when a token has length zero. The `tokens.filter(Boolean)` guard
in `kw.toLowerCase().split(/\s+/).filter(Boolean)` ensures empty tokens are
dropped before this loop.

### `readJsonl` chunked streaming + `0x7b` fast-reject

`core/mem/internal/jsonl.ts:readJsonl` is the canonical JSONL reader for every
platform adapter. It is **not** `fs.readFileSync` + `data.split("\n")` — that pattern
allocated the entire file (tens of MB on long Claude sessions) as one string
and could not honor the `"stop"` short-circuit until the whole file was
already in memory.

Current implementation:

1. **Chunked sync streaming** via `fs.openSync` + `fs.readSync` with a
   256 KB buffer. Lines are reassembled across chunk boundaries via a
   `leftover` string; only one chunk's worth of bytes is resident at a time.
2. **Byte-prefix fast-reject** — before allocating an exception path, skip
   any line whose first byte is not `0x7b` (`{`). A JSONL event line begins
   with `{` virtually always; blank lines, occasional preambles, partial
   writes from a still-running CLI, etc. all get rejected without paying the
   `JSON.parse` + runtime-guard cost. The check is `line.charCodeAt(0)
!== OPEN_BRACE`.
3. **`"stop"` short-circuit** — the visitor closure can return `"stop"` to
   signal "I have what I need" (used by `readJsonlFirst` and
   `findInJsonl(maxLines<100)`). The reader closes the file and returns
   immediately, never reading further chunks.

Measured impact on a 36 MB Claude session (Trellis dogfood):

| Operation                           | Before (full read + split) | After (chunked + 0x7b skip) |
| ----------------------------------- | -------------------------- | --------------------------- |
| `tl mem list`                       | ~3.5s                      | ~0.67s                      |
| `tl mem extract --phase brainstorm` | ~5.8s                      | ~0.73s                      |

Rules for extending:

- Every platform adapter MUST go through `readJsonl` / `readJsonlFirst` /
  `findInJsonl`. Never reintroduce `fs.readFileSync` for a session file.
- Don't replace the `0x7b` fast-reject with a regex test or a `trim`
  comparison — the byte-level check is the cheapest filter.
- Keep the visitor closure pure-synchronous. Async closures would force the
  read loop into `for await`, which on `fs.openSync` handles is more
  expensive than a sync chunk read and breaks the `"stop"` short-circuit.

### Mock `node:os` BEFORE importing the adapters

Module-load constants in `core/mem/internal/paths.ts` (`CLAUDE_PROJECTS`,
`CODEX_SESSIONS`, …) capture `os.homedir()` once. Core tests must mock
`node:os` via `vi.hoisted` and `vi.mock("node:os", ...)` _before_
`await import("../../src/mem/adapters/...")`. See
`packages/core/test/mem/adapters.test.ts` for the canonical pattern.

### Adding a new platform without updating all dispatchers

A new platform requires updates in:

| Site                                             | What                         |
| ------------------------------------------------ | ---------------------------- |
| `MemSourceKind` (`core/mem/types.ts`)            | union member                 |
| `core/mem/sessions.ts:listAll`                   | call to new `*ListSessions`  |
| `core/mem/sessions.ts:extractDialogue`           | switch case                  |
| `core/mem/sessions.ts:searchSession`             | switch case                  |
| `core/mem/projects.ts` `by_platform` aggregation | new key with default `0`     |
| CLI `cmdHelp`                                    | mention in `--platform` line |

There is no exhaustiveness check — TypeScript's `switch` over `s.platform`
will warn for unhandled cases only if every dispatcher uses an explicit
discriminated union, which they do; trust the compiler here.

---

## Runtime validation (no zod)

`core/mem/` does **not** use `zod` — `@mindfoldhq/trellis-core` keeps a
zero-dependency surface (see `trellis-core-sdk.md`). External platform shapes
are modeled as loose TypeScript `interface`s with every field optional, and
the adapters guard fields at the point of use with plain `typeof` / `Array.isArray`
checks. The public domain types live in `core/mem/types.ts`:

| Type                                                                 | Domain                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `MemSourceKind` / `MemSourceFilter`                                  | `"claude" \| "codex" \| "devin" \| "grok" \| "opencode" \| "pi" \| "zcode"` (+ `"all"` for filters) |
| `MemSessionInfo`                                                     | unified session metadata across platforms                           |
| `DialogueRole` / `DialogueTurn`                                      | `"user" \| "assistant"` and a cleaned turn                          |
| `SearchExcerpt` / `SearchHit` / `MemSearchMatch` / `MemSearchResult` | search output                                                       |
| `MemFilter`                                                          | normalized cross-cutting filter (CLI flags translate into this)     |
| `MemContextTurn` / `MemContextResult`                                | dialogue-context window output                                      |
| `BrainstormWindow` / `MemDialogueGroup` / `MemExtractResult`         | phase-slicing output                                                |
| `MemProjectSummary`                                                  | project aggregation output                                          |
| `MemWarning`                                                         | structured warning returned to the CLI                              |

The loose per-platform event interfaces (`CodexEvent`, `CodexPayload`,
`ClaudeEvent`, …) stay local to their adapter file.

### Validation rules

- **Stay loose**: external event interfaces keep every field optional, so an
  upstream format addition never breaks parsing — unknown fields are simply
  ignored.
- **Guard at use**: check `typeof x === "string"` / `Array.isArray(x)` before
  consuming a field; never assume shape.
- **Keep schema-mismatch silent**: `readJsonl` skips lines that fail
  `JSON.parse`. Don't log per-line warnings — production session files contain
  legitimately diverse event shapes (tool_result, errors, telemetry) that we
  don't care about. Surface a structured `MemWarning` only for whole-operation
  conditions the caller should know about.

When extending `MemSessionInfo` (e.g. adding a `conversation_id` field for a
new platform), every `*ListSessions` function must populate the field (or
explicitly leave it undefined for platforms that don't have it). Forgetting to
populate it on platform A while platform B does will cause inconsistent output
across platforms.

---

## Output formatting

Formatting is CLI-only — these helpers live in `packages/cli/src/commands/mem.ts`,
never in core:

| Helper                          | Purpose                                                                         |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `commands/mem.ts:shortDate`     | `iso.slice(0, 16).replace("T", " ")` — minute-precision local-looking timestamp |
| `commands/mem.ts:shortPath`     | replaces `$HOME` with `~`; `(no cwd)` when undefined                            |
| `commands/mem.ts:printSessions` | tabular human-readable dump shared by `cmdList`                                 |

Every subcommand supports `--json`. JSON output is structurally stable and is
the contract for AI agents consuming `mem` output. The CLI maps core's
camelCase result fields to the stable user-visible JSON names (`platform`,
`by_platform`, `parent_id`, `is_hit`, `total_turns`, …). If you change a field
name in JSON output (e.g. rename `hit_count` → `total_hits`), assume an AI
somewhere is parsing it and version the change.

---

## Test conventions

Tests follow the package boundary: pure retrieval logic is tested in core,
CLI-wrapper behavior is tested in the CLI.

Core tests (`packages/core/test/mem/`):

| File                | What it covers                                                                                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helpers.test.ts`   | filtering / cleaning / search primitives: `inRange`, `inRangeOverlap`, `sameProject`, `stripInjectionTags`, `isBootstrapTurn`, `chunkAround`, `searchInDialogue`, `relevanceScore` |
| `adapters.test.ts`  | per-platform `*ListSessions` / `*ExtractDialogue` / `*Search` against synthetic JSONL / JSON fixtures with mocked `os.homedir()`                                                   |
| `phase.test.ts`     | `parseTaskPyCommand(sAll)`, `commandFromCodexArguments`, `collectClaudeTurnsAndEvents`, `collectCodexTurnsAndEvents`, `collectPiTurnsAndEvents`, `buildBrainstormWindows`          |
| `cross-day.test.ts` | cross-day session must survive `--since` later than `created`; pins the `inRangeOverlap` contract                                                                                  |
| `api.test.ts`       | the public orchestration API (`listMemSessions`, `searchMemSessions`, `readMemContext`, `extractMemDialogue`, `listMemProjects`) returning structured results + warnings           |

CLI tests (`packages/cli/test/commands/`):

| File                      | What it covers                                                                                                        |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `mem-helpers.test.ts`     | CLI-only helpers: `parseArgv`, CLI flag → `MemFilter` translation, `shortDate`, `shortPath`                           |
| `mem-integration.test.ts` | end-to-end `runMem` with stdout capture, `--json` output shape, exit behavior, the OpenCode-unavailable stderr notice |

### Fixture pattern (core adapter tests)

Mandatory for any new platform-parser test in `packages/core/test/mem/`:

1. **`vi.hoisted` block** mints a tmpdir for `fakeHome`. This runs _before_
   module resolution so `core/mem/internal/paths.ts`'s `os.homedir()`-derived
   constants capture the fake value.
2. **`vi.mock("node:os", ...)`** preserves the rest of the `os` API
   (`tmpdir`, `EOL`, etc.) — Vitest itself uses them. Spread `actual` and only
   override `homedir`.
3. **`await import("../../src/mem/adapters/...")`** _after_ the mock is set up.
4. **Per-test fixture seeding**: write minimal JSONL / JSON files into
   `<fakeHome>/.claude/projects/...` or `<fakeHome>/.codex/sessions/...`.
   OpenCode fixture seeding is not applicable in 0.6.0-beta.4 — the reader
   is a degraded no-op and tests assert "returns empty".
5. **`utimesSync`** is the canonical way to anchor `mtime` for `updated`
   assertions — `fs.statSync(file).mtime` is what the adapters read.
6. **`afterEach`** cleans up its own fixture files; tests must be isolated
   from each other within the suite.

### What new tests must cover

When adding a feature to `mem`:

- A new core filter / cleaning / search primitive → `core/test/mem/helpers.test.ts`.
- A new injection tag → `helpers.test.ts` `stripInjectionTags` test asserting
  the tag is removed AND a paragraph adjacent to the tag survives intact.
- A new platform → new `*ListSessions` / `*ExtractDialogue` block in
  `core/test/mem/adapters.test.ts` mirroring the existing per-platform groups.
- A bug fix touching filtering → `core/test/mem/cross-day.test.ts` style
  regression: a fixture with a known boundary case + the assertion that pins
  the fix.
- A new shell-arg / Codex-argument form picked up by the phase parsers →
  `core/test/mem/phase.test.ts` fixture with the exact literal the AI emitted
  (`SMOKE=$(...)`, heredoc-embedded prose, `argv[]` arrays, etc.) plus an
  assertion on the resulting window count and slug labels. The dogfood case
  studies live under `.trellis/tasks/05-08-mem-phase-slice/` and
  `.trellis/tasks/05-09-mem-phase-multi/`.
- A new CLI flag or output change → `mem-helpers.test.ts` for parsing +
  `mem-integration.test.ts` for end-to-end behavior.

### What tests must NOT do

- Don't assert on whole stdout block in human-readable mode — the format
  changes (line spacing, padding). Assert on `--json` output instead.
- Don't write fixtures outside `fakeHome`. The adapters' path constants only
  know about `HOME`-derived paths; tests using `os.tmpdir()` directly will not
  be exercised by the parsers.
- Don't import a core adapter without the `node:os` mock in place — the
  constants would lock onto the real `~/.claude` etc. and your test would
  either pass by accident or pollute the developer's actual session store.
- Don't move pure retrieval assertions into the CLI suite. If a CLI test would
  only exercise core logic, write it in `packages/core/test/mem/` instead.

---

## Public API surface

### Core — `@mindfoldhq/trellis-core/mem`

The reusable retrieval API, importable by the CLI, daemons, and future SDK
consumers. Exposed only on the `/mem` subpath — **not** the root barrel.

| Export                                                                                                                                                      | Use                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `listMemSessions`, `searchMemSessions`, `readMemContext`, `extractMemDialogue`, `listMemProjects`                                                           | five orchestration entry points; search/context/extract return `warnings`, list/projects accept `onWarning` |
| `MemSessionNotFoundError`                                                                                                                                   | typed error for `context` / `extract` against an unknown session id                        |
| `MemSessionInfo`, `MemFilter`, `DialogueTurn`, `SearchHit`, `MemSearchResult`, `MemContextResult`, `MemExtractResult`, `MemProjectSummary`, `MemWarning`, … | input/output types (see `core/mem/types.ts`)                                               |

Internal core modules (`filter.ts`, `search.ts`, `dialogue.ts`, `context.ts`,
`phase.ts`, the adapters, and everything under `internal/`) are exercised
directly by `packages/core/test/mem/**` but are **not** part of the published
subpath surface — the CLI must not deep-import them.

### CLI — `packages/cli/src/commands/mem.ts`

| Export                                                       | Use                                          |
| ------------------------------------------------------------ | -------------------------------------------- |
| `runMem(args)`                                               | Entry point — `tl mem ...` calls into this   |
| `parseArgv(argv)` and the CLI flag → `MemFilter` translation | argv parsing — used by `mem-helpers.test.ts` |
| `shortDate`, `shortPath`                                     | terminal formatting — tested directly        |

The CLI wrapper composes the core API, renders results, maps warnings to
stderr, emits the OpenCode-unavailable notice, and owns exit codes.

---

## Reference

- `packages/core/src/mem/` — retrieval engine (adapters, search, context, phase, projects)
- `packages/core/src/mem/index.ts` — `@mindfoldhq/trellis-core/mem` public surface
- `packages/cli/src/commands/mem.ts` — CLI wrapper (`runMem`, argv parsing, rendering)
- `packages/core/test/mem/` — core retrieval tests (helpers, adapters, phase, cross-day, api)
- `packages/cli/test/commands/mem-helpers.test.ts` — CLI argv / formatting tests
- `packages/cli/test/commands/mem-integration.test.ts` — end-to-end `runMem`
- `.trellis/tasks/05-14-mem-core-channel-reuse/` — the mem-core extraction task
- `.trellis/tasks/05-08-mem-since-cross-day-filter/` — historical context for
  the `inRangeOverlap` switch
- `.trellis/tasks/05-08-mem-phase-slice/` — historical context for the
  `--phase` flag and `[task.py create, start)` boundary signal
