# Campaign 2 Design: Property Tests, Formal Invariants & Cross-Repo Golden Contracts

## Architecture & Module Design

Using `codebase-design` vocabulary:

- **`packages/cli/src/utils/gitignore-merge.ts` (Module)** — extracts `mergeTrellisGitignore(existingContent, templateContent?)` out of the 3,382-LOC `update.ts` monolith into a pure **Interface** with zero filesystem side effects. Putting the **Seam** at the pure string-to-string transform gives high **Leverage** (used identically by `update.ts` and `fast-check` differential tests against `git check-ignore`) and **Locality** (future ignore-merge rules change in one place). Passes the **Deletion Test** because removing it would force callers and tests back into full CLI integration harnesses.
- **`packages/core/src/mem/internal/sqlite-readonly.ts` (Module, internal SQL scanner Seam)** — preserves its existing public **Interface** (`openSqliteReadOnly`, `scanTableSafe`, `stripSqlLineComments`, error classes) while deepening its private schema **Implementation** with a quote- and comment-aware SQL scanner (`stripSqlComments`, `stripSqlLiterals`, `splitTopLevelCommas`, `firstIdentifier`, `parseColumnDefinitions`) plus strict `decodeRecord` bounds checks.
- **Task Hierarchy & Path Containment (Python Modules)** — keeps existing script entry **Interfaces** intact while enforcing DAG invariants in `cmd_add_subtask`, cycle-safe rendering in `cmd_list`, optional `archived_names` parity on `display_task_status`, and NUL-byte fail-closed checks at the single containment **Seam** in `paths.py`, `active_task.py`, `task_utils.py`, and `context_roots.py`. Both `.trellis/scripts/` and `packages/cli/src/templates/trellis/scripts/` remain exact mirrors.
- **`trellis-hud` `ProjectScanner.truncateUTF8` (Module method)** — exposes a small pure **Interface** (`truncateUTF8(_ data: Data, maxBytes: Int) -> Data`) so both `loadTaskDocument` and `GoldenContractTests.swift` cross the same **Seam**.
- **Cross-Repo Golden Contracts (Shared Adapter Fixtures)** — versioned JSON files (`schemaVersion: 1`) act as language-neutral **Adapters** locking semantic parity between Trellis (TS/Python) and `trellis-hud` (Swift). Stored in `Trellis/contracts/golden/*.json` and mirrored byte-for-byte in `trellis-hud/Tests/TrellisCoreTests/Fixtures/golden/*.json`.

## Implicit Invariants & Counterexample Audit

| ID | Target | Invariant | Confirmed Counterexample | Fix Strategy |
| --- | --- | --- | --- | --- |
| C1 | `sqlite-readonly.ts` | Single-column `INTEGER` primary key (inline or table-level, excluding `DESC`) aliases rowid | `PRIMARY KEY (id)` returned `id: null` | Extend `rowidAliasIndex` to handle table-level single-col PK on exact `INTEGER` and exclude inline `PRIMARY KEY DESC` |
| C2 | `sqlite-readonly.ts` | `CREATE TABLE` lexer handles `--`, `/* */`, string literals, quoted idents (`""`) | Comments/commas/quotes corrupted column names | Single-pass quote/comment-aware scanner and doubled-quote unescaping |
| C3 | `sqlite-readonly.ts` | `WITHOUT ROWID` PK detection ignores literal defaults | `DEFAULT 'primary key'` swapped PK/value columns | Apply `stripSqlLiterals` before matching `PRIMARY KEY` |
| C4 | `sqlite-readonly.ts` | `ALTER TABLE ADD COLUMN` fills omitted trailing columns; truncated records throw `SqliteParseError` | Omitted column missing; out-of-bounds record silent | Parse literal `DEFAULT` (or `null`) for omitted trailing slots; add bounds checks in `decodeRecord` |
| C5 | `task_store.py::cmd_add_subtask` | Active task parent-child links form a strict DAG | Self-parent and 3-cycle succeeded with rc 0 | Require `is_within_tasks_dir`, forbid `parent == child`, walk ancestors with `visited` |
| C6 | `task.py::cmd_list` | Cycle-safe traversal; text count == `--json` count | 2/3-cycle vanished (`Total: 0`); reachable cycle risks `RecursionError` | `visited` set in `_print_task` + fallback sweep over unvisited sorted keys |
| C7 | `tasks.py::display_task_status` | Cross-repo parity for planning parent with archived child | `tasks.py` returned `"planning"` vs HUD `"active"` | Add `get_archived_task_names(tasks_dir)` and optional `archived_names` param |
| C8 | `paths.py`, `active_task.py`, `task_utils.py` | Task ref/dir resolvers fail closed on `\x00` | `resolve_task_ref("foo\x00bar", repo)` raised `ValueError` | Reject `"\x00"` upfront and catch `(OSError, RuntimeError, ValueError)` |
| C9 | `context_roots.py` | Context containment rejects `\x00` cleanly on Py 3.9–3.15 | Py 3.9 accepted `foo\x00bar`; Py 3.11+ raised `ValueError` | Reject `"\x00"` upfront and catch `(OSError, ValueError)` |
| C10 | `ProjectScanner.swift::loadTaskDocument` | Truncation at `maxDocumentBytes` preserves valid UTF-8 | `data.prefix(maxDocumentBytes)` could cut mid-codepoint | Add `ProjectScanner.truncateUTF8(_:maxBytes:)` backing off continuation bytes |
| C11 | `sqlite-readonly.ts::readSignedBE` *(discovered by `fast-check`)* | 64-bit signed integers within JS safe range decode with exact precision | Negative 8-byte ints (e.g. `-3228232188557971`) lost low bits when accumulated unsigned near `2^64` in float64 (`-3228232188557312`) | Decode `n > 6` via exact `BigInt` two's-complement math before `Number(...)` |

## Formally Proven Properties (Verified by PBT)

1. **UTF-8 Truncation Maximality & Equivalence**: For all valid UTF-8 byte strings `B` and `cap > 0`, `R = truncate(B, cap)` satisfies: `|R| <= cap`, `R` is a byte prefix of `B`, `R` is valid UTF-8, `R` is the unique maximal valid UTF-8 prefix within `cap`, `truncate(R, cap) == R`, and Python / OpenCode JS / Pi TS / OMP TS / Swift produce identical bytes.
2. **`.gitignore` Merge Preservation & Idempotency**: `merge(merge(x)) === merge(x)`, BOM and CRLF/LF preserved, user lines preserved verbatim at suffix, and differential `git check-ignore` checks confirm bundled local-state rules ignore defaults while keeping user negations and tracked workflow files visible.
3. **Task Hierarchy Forest Invariants**: Acyclicity, bidirectional parent↔child symmetry across active tasks, no dangling active parent after archive, `cmd_list` text count == `--json` count with descendant preservation under `--mine`/`--status`, and `display_task_status` parity.
4. **Realpath Containment Closure**: Fuzzing `..`, symlinks, broken symlinks, sibling prefixes (`/repo-evil`), `\x00`, backslashes, and `~/../../` never escapes allowed roots and never raises unhandled exceptions.

## Test Layout & Python Parity Rationale

`packages/cli/test/regression.test.ts` asserts that `.trellis/scripts/` and `packages/cli/src/templates/trellis/scripts/` contain the exact same set of `.py` files byte-for-byte. Therefore Python property tests live at `packages/cli/test/property/python/` and run via `uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python`.

## Golden Contract Schemas (`schemaVersion: 1`)

1. `task-hierarchy-v1.json`: display status, progress, umbrella phase/warning suppression, cycle-safe ordering, filtered descendant preservation.
2. `worktree-roots-v1.json`: normal repo, dual-root linked worktree + subdir, missing `commondir` fallback, empty `commondir` rejection, submodule exclusion, symlinked `.trellis` dedup, sibling-prefix boundaries.
3. `hook-events-v1.json`: `HookResponsePolicy` stdout responses, multi-workspace `file://` longest-prefix matching, timestamp ms→s normalization, `extractTaskDir` archive skipping, `classifyTool` mappings.
4. `workflow-selection-v1.json`: 4-layer workflow precedence, inline YAML comments/quotes, spec budget limits, and shared `utf8TruncationCases` hex parity across Python/JS/TS/Swift.

## Rollback

- Each repo commits independently (`Trellis` and `trellis-hud`); rolling back reverts the single Campaign 2 commit in each repo.
- `fast-check` is `devDependencies`-only; `packages/core` retains zero runtime dependencies.
