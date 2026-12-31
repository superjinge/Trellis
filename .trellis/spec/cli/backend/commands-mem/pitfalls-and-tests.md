# `tl mem` — Common Pitfalls, Validation, Tests & Public API

## Common Pitfalls

- **Single-point `inRange` drops cross-day sessions**: use `inRangeOverlap(created, updated, f)` — never `inRange(created, f)`.
- **Filename-timestamp short-circuit**: never skip Codex sessions where `tsFromName < f.since`; stat the file for `updated` and apply `inRangeOverlap`.
- **Bypassing `stripInjectionTags`**: always strip injection tags BEFORE `isBootstrapTurn`, passing `originalLength` so the size threshold checks raw input length.
- **Mishandling compaction**: Claude/Codex reset `turns`; Pi rebuilds the active branch from the latest `compaction` entry (linear scan leaks abandoned branches/old rows). Keep synthetic `[compact summary]` / `[compact]` markers.
- **Zero-length token loop**: in `searchInDialogue`, advance `from = idx + tok.length` and filter empty tokens (`split(/\s+/).filter(Boolean)`).
- **Mock `node:os` BEFORE importing adapters**: `core/mem/internal/paths.ts` captures `os.homedir()` once at module load. Use `vi.hoisted` + `vi.mock("node:os", ...)` before `await import("../../src/mem/adapters/...")`.
- **Adding a platform without updating all dispatchers**: update `MemSourceKind` (`core/mem/types.ts`), `core/mem/sessions.ts` (`listAll`, `extractDialogue`, `searchSession`), `core/mem/projects.ts` (`by_platform` key default `0`), and CLI `cmdHelp`.

### `readJsonl` Chunked Streaming + `0x7b` Fast-Reject

`core/mem/internal/jsonl.ts:readJsonl` is the canonical JSONL reader — never reintroduce `fs.readFileSync` + `split("\n")`:

1. **Chunked sync streaming** via `fs.openSync` + `fs.readSync` (256 KB buffer + `leftover` line reassembly).
2. **Byte-prefix fast-reject**: skip lines where `line.charCodeAt(0) !== OPEN_BRACE` (`0x7b`) before `JSON.parse` (don't replace with regex or `trim`).
3. **`"stop"` short-circuit**: returning `"stop"` closes the file immediately (used by `readJsonlFirst`, `findInJsonl`). Keep visitor closures pure-sync.

---

## Runtime Validation (No `zod`)

`@mindfoldhq/trellis-core` is zero-dependency (no `zod`). Domain types live in `core/mem/types.ts` (`MemSourceKind` = `"claude" | "codex" | "devin" | "grok" | "opencode" | "pi" | "zcode"`, `MemSourceFilter`, `MemSessionInfo`, `DialogueRole`, `DialogueTurn`, `SearchExcerpt`, `SearchHit`, `MemSearchMatch`, `MemSearchResult`, `MemFilter`, `MemContextTurn`, `MemContextResult`, `BrainstormWindow`, `MemDialogueGroup`, `MemExtractResult`, `MemProjectSummary`, `MemWarning`). Loose per-platform event interfaces stay local to each adapter.

- Keep all external event fields optional so upstream additions don't break parsing.
- Guard consumed fields with `typeof` / `Array.isArray` at point of use.
- Skip `JSON.parse` failures silently (no per-line warnings); emit `MemWarning` only for whole-operation conditions.
- Populate every new `MemSessionInfo` field consistently across all `*ListSessions` implementations (or explicitly `undefined`).

---

## Output Formatting (CLI-only)

Helpers in `packages/cli/src/commands/mem.ts` (never in core): `shortDate` (`iso.slice(0, 16).replace("T", " ")`), `shortPath` (`$HOME` → `~`, `(no cwd)` when undefined), `printSessions`. Every subcommand supports `--json`; treat user-visible JSON field names (`platform`, `by_platform`, `parent_id`, `is_hit`, `total_turns`, …) as a versioned agent contract.

---

## Test Conventions

- **Core** (`packages/core/test/mem/`): `helpers.test.ts` (filter/clean/search primitives), `adapters.test.ts` (per-platform fixtures with mocked `os.homedir()`), `phase.test.ts` (shell/Codex arg forms & window building), `cross-day.test.ts` (`inRangeOverlap` regression), `api.test.ts` (5 public orchestration APIs + warnings).
- **CLI** (`packages/cli/test/commands/`): `mem-helpers.test.ts` (`parseArgv`, flags → `MemFilter`, `shortDate`, `shortPath`), `mem-integration.test.ts` (`runMem`, `--json`, exit codes, OpenCode stderr notice).

**Mandatory fixture pattern (core adapters)**:
1. `vi.hoisted` creates `fakeHome` tmpdir before module resolution.
2. `vi.mock("node:os", ...)` spreads `actual` and overrides only `homedir`.
3. `await import("../../src/mem/adapters/...")` after mock setup.
4. Seed minimal fixtures inside `fakeHome` (OpenCode is a degraded no-op asserting empty).
5. Anchor `mtime` with `utimesSync`; clean up in `afterEach`.

**Rules**:
- New filter/search primitive or injection tag → `helpers.test.ts` (assert tag removed AND adjacent paragraph intact).
- New platform → `adapters.test.ts` block; filtering bug fix → `cross-day.test.ts`-style boundary regression; new shell/Codex arg form → `phase.test.ts` literal fixture; new CLI flag/output → `mem-helpers.test.ts` + `mem-integration.test.ts`.
- Do NOT assert on full human-readable stdout (assert on `--json`).
- Do NOT write fixtures outside `fakeHome`, import adapters without `node:os` mock, or put pure retrieval tests in CLI suite.

---

## Public API Surface

- **Core (`@mindfoldhq/trellis-core/mem` subpath only — not root barrel)**: `listMemSessions`, `searchMemSessions`, `readMemContext`, `extractMemDialogue`, `listMemProjects` (search/context/extract return `warnings`; list/projects take `onWarning`), `MemSessionNotFoundError`, and types from `core/mem/types.ts`. CLI must NOT deep-import internal core modules (`filter.ts`, `search.ts`, `dialogue.ts`, `context.ts`, `phase.ts`, adapters, `internal/`).
- **CLI (`packages/cli/src/commands/mem.ts`)**: `runMem(args)`, `parseArgv(argv)`, `shortDate`, `shortPath`. CLI owns rendering, stderr warnings, OpenCode notice, and exit codes.

## Reference

`packages/core/src/mem/` (`index.ts`, adapters, search/context/phase/projects), `packages/cli/src/commands/mem.ts`, `packages/core/test/mem/`, `packages/cli/test/commands/mem-{helpers,integration}.test.ts`.
