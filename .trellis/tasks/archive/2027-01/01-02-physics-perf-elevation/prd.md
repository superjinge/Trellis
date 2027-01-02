# Physics-Limit Trellis Performance & Root-Cause Elevation

## Goal

Drive every Trellis hot path (`trellis mem`, `trellis channel`, per-turn and SessionStart Python hooks, `task.py` tree operations, and `trellis init`/`update`) within striking distance of physical hardware limits (NVMe I/O bandwidth, DRAM scan throughput, interpreter boot floor, and single-syscall / single-spawn floor) by fixing asymptotic, allocation, syscall, and process-spawn root causes and deleting duplicate wrappers — with **zero** caching daemons, **zero** stateful `mem` indexes, **zero** artificial caps/truncations, and **zero** public contract breaks.

## Confirmed Hardware & Baseline Facts

Target host baseline (`sysctl`, `node -v`, `python3 --version`, measured 2027-01-02):
- **CPU / Memory / Storage**: Apple M1 Pro (8P Firestorm + 2E Icestorm cores @ ~3.2 GHz, 12 MB P-cluster L2, 32 GB LPDDR5 @ 204.8 GB/s DRAM bandwidth, NVMe SSD ~5 GB/s seq / ~20 µs 4KB `pread`).
- **Runtimes**: Node `v25.2.1`, Python `3.9.6`, Trellis CLI `0.8.0-personal.11`.
- **Installed channel providers**: `claude` (`/Users/superjinge/.nvm/versions/node/v25.2.1/bin/claude`) is installed; `codex` is absent.

| Hot Path | Measured Baseline | Physical Floor / Bottleneck | Target |
| --- | ---: | --- | ---: |
| `python3 -c pass` | `27.27 ms` | Interpreter boot floor | reference |
| `node -e ""` | `42.05 ms` | V8/Node boot floor | reference |
| Single `git status --porcelain=v1 -b` | `~24 ms` | OS spawn + git index stat | reference |
| `trellis mem projects` (664 sessions) | `1672.11 ms` | `~13 ms` I/O (664 head+tail 32KB `pread`) + 42 ms boot | `< 110 ms` |
| `listMemSessions` (`pi` 219 + `antigravity` 445) | `453.67 + 475.66 ms` | 77% CPU in `readJsonl` + `Buffer.slice` | `< 35 ms` |
| `searchMemSessions("trellis channel")` | `2747.70 ms` | ~10–30 ms raw DRAM scan over ~150 MB | `< 140 ms` |
| `get_context.py` (full) | `349.51 ms` | 5 serial `git` (158 ms) + Node (52 ms) + `realpath` (38 ms) | `< 85 ms` |
| `task.py spec-check --drift` | `127.35 ms` | `353` `realpath` syscalls + per-spec `git` calls | `< 55 ms` (`< 5 ms` in-proc) |
| `session-start.py` hook | `130.04 ms` | Nested Python subprocess for `get_context.py` | `< 65 ms` |
| `inject-workflow-state.py` hook (every turn) | `66.95 ms` | Heavy imports + DOTALL regex over `workflow.md` | `< 36 ms` |
| `task.py list` | `70.13 ms` | `O(T^2)` task/archive `task.json` rescans | `< 40 ms` (50 act / 500 arch) |
| `trellis channel list --all` | `90.09 ms` | Full `events.jsonl` read per channel + dup CLI store | `< 55 ms` (50 ch / 50k ev) |
| `channel` contended append (8 writers) | `< 40 ops/s` | Fixed 25 ms lock sleep + `O(N)` read in lock | `> 800 events/s` (`< 0.4 ms` uncontended) |

Detailed `file:line` evidence lives in [research/perf-100x-audit.md](./research/perf-100x-audit.md) (`E-01` .. `E-12`).

## Requirements

- **R-01 (`01-mem-byte-scanner-and-tag-stripper`)**: Provide zero-copy `Buffer`-based tail scanning (`readJsonlTail`), byte-predicate line filtering (`readJsonlFiltered`), and escape-safe UTF-8 token pre-filtering (`fileMayContainAllTokens`) in `mem/internal/jsonl.ts`, plus single-pass precompiled `stripInjectionTags` in `mem/dialogue.ts` (`E-01`).
- **R-02 (`02-sqlite-btree-seek-and-lazy-columns`)**: Add `O(log N)` rowid B-tree seek (`seekRowid`), auxiliary index B-tree prefix scan (`scanIndexPrefix`), and lazy projected column decoding (`SqliteScanOptions`) skipping non-projected overflow page chains in `sqlite-readonly.ts` (`E-02`).
- **R-03 (`03-channel-lock-and-single-fd-append`)**: Replace fixed 25 ms lock sleep with adaptive sub-ms backoff, consolidate torn-tail truncation/seq reconciliation/append on a single FD, and make `readChannelEvents` cursor/tail pagination `O(page_bytes)` (`E-03`).
- **R-04 (`04-python-git-and-session-context-pipeline`)**: Collapse 5 serial root `git` spawns and `3*K` polyrepo `git` spawns via `collect_git_status_and_branch` + concurrent `status`/`log`, and eliminate the Node `trellis --version` spawn (`E-04`).
- **R-05 (`05-spec-and-workflow-validator-fastpath`)**: Eliminate 353+ redundant `Path.resolve()` calls in `spec_check.py`, batch `--drift` history into one `git log` stream, and convert `workflow_check.py` + `workflow-validator.ts` to single-pass scanners (`E-05`).
- **R-06 (`06-mem-metadata-head-tail-listing`)**: Convert `antigravity`, `pi`, `claude`, `codex`, and `grok` session listing to bounded head+tail metadata extraction plus SQLite catalog projection (`E-06`).
- **R-07 (`07-mem-simd-prefilter-and-parallel-search`)**: Gate JSONL search files/lines with escape-safe byte pre-filtering, push column projections into SQLite adapters (`opencode`, `zcode`, `devin`), and make `searchInDialogue` excerpt scoring `O(H)` (`E-07`).
- **R-08 (`08-channel-event-driven-watch-and-incremental-reducers`)**: Replace 200 ms open/stat polling in `watchEvents` with persistent-FD `fs.watch` delivery, eliminate `O(W*N)` second pass in `reduceWorkerRegistry`, and export `summarizeChannelHeadTail` (`E-08`).
- **R-09 (`09-shared-hooks-zero-import-fastpath`)**: Run `get_context_text` in-process from `session-start.py`, lazy-load slow modules in `_hook_runtime.py`, and remove DOTALL regex backtracking in `inject-workflow-state.py` (`E-09`).
- **R-10 (`10-task-store-and-queue-linear-scan-elimination`)**: Introduce a single-pass `os.scandir` `TaskDirectorySnapshot` eliminating `O(T^2)` task/archive `task.json` rescans without touching `active_task.py` (`E-10`).
- **R-11 (`11-cli-channel-dedup-and-batched-guard`)**: Delete duplicate CLI `store/watch.ts` and full-file read wrappers, wire `channel list` to `summarizeChannelHeadTail`, and collapse `enforceSpawnBudget` to 1 bucket scan + 1 batched `ps` (`E-11`).
- **R-12 (`12-cli-parallel-template-io-and-hash-pipeline`)**: Add zero-copy LF fast path in `computeHash`, deduplicate `mkdir` calls, batch `.template-hashes.json` writes into one atomic write, and parallelize template/backup file I/O across available concurrency (`E-12`).
- **R-13 (`13-python-common-lazy-init`)**: Eliminate the `+31.22 ms` eager `common/__init__.py` and `task.py` import tax via PEP 562 lazy `__getattr__` loading while preserving Windows UTF-8 setup and external exports, and wire `task.py:cmd_list` to `TaskDirectorySnapshot` (Frontier 1 measurement follow-up).
- **R-14 (`14-mem-filtered-extract-and-simd-prefilter`)**: Accelerate `fileMayContainAllTokens` / `filesMayContainAllTokens` with 2-byte native `memmem` anchor pairs + shared scan buffer and switch JSONL dialogue `extract()`/`collect()` across `antigravity`, `pi`, `claude`, `codex`, and `grok` to `readJsonlFiltered` with zero-false-negative escape bailouts (Frontier 1 measurement follow-up).
- **R-15 (`trellis channel` Coordination)**: Coordinate all cross-task contract handoffs, blocker notices, and before/after benchmark ledgers through project-scoped forum `perf-elevation-board` and chat bus `perf-elevation-bus`.

## Acceptance Criteria

- **AC-01**: `stripInjectionTags` matches legacy output byte-for-byte on clean and tagged corpora, runs `> 500 MB/s` on clean text and `> 10x` faster on tagged text; `fileMayContainAllTokens` passes `fast-check` JSON-escape/UTF-8 losslessness tests with 0 false negatives.
- **AC-02**: `seekRowid` completes in `<= 4` page reads on a 10k-row SQLite fixture (`< 100 µs`), `scanIndexPrefix` returns exact matching rows (or `null` when no index matches), and projected `scanTable` skips overflow page `pread`s for unprojected columns.
- **AC-03**: Channel append sustains `> 800 events/s` across 8 contended writers (`< 0.4 ms` uncontended); `readChannelEvents(..., { limit: 20 })` completes in `< 0.5 ms` on a 50k-event log; torn-tail recovery and idempotency invariants hold under concurrency stress.
- **AC-04**: `get_context.py` executes in `< 85 ms` with JSON/text output equivalence and zero Node subprocess spawn.
- **AC-05**: `analyze_spec_health` executes in `< 5 ms` in-process, `task.py spec-check --drift` runs in `< 55 ms` with a single `git log` stream, and `workflow-contract-parity.test.ts` + `workflow-cli-validate.test.ts` pass.
- **AC-06**: `listMemSessions` across all 664 local sessions completes in `< 35 ms` and `trellis mem projects` CLI in `< 110 ms`, matching baseline output field-for-field.
- **AC-07**: `searchMemSessions("trellis channel")` completes in `< 140 ms` with 100% identical `matches`, `totalMatches`, `score`, and `excerpts` versus un-prefiltered baseline.
- **AC-08**: `watchEvents` delivers new events in `< 10 ms` without 200 ms open/stat polling; `reduceWorkerRegistry` scales linearly (`O(N + W)`); `summarizeChannelHeadTail` is exported from `@mindfoldhq/trellis-core/channel`.
- **AC-09**: `session-start.py` runs in `< 65 ms` (zero nested Python spawn) and `inject-workflow-state.py` in `< 36 ms` median, passing `workflow-hooks-guardrails.test.ts` and dogfood parity checks.
- **AC-10**: `task.py list` runs in `< 40 ms` on a synthetic 50-active + 500-archived fixture with exact output equivalence and `active_task.py` untouched.
- **AC-11**: Duplicate CLI `store/watch.ts` and full-file read wrappers are deleted (zero remaining callers); `channel list` runs in `< 55 ms` across 50 channels / 50k events; `enforceSpawnBudget` runs in `< 18 ms` with `<= 1` `ps` invocation.
- **AC-12**: `computeHash` allocates zero normalized strings on LF-clean input, batches manifest writes to 1 atomic rename, and speeds up temp-repo `init`/`update` by `3x–6x` with SHA-256 parity.
- **AC-13**: `import common` completes in `< 28 ms` without loading `common.paths`/`common.active_task`, `task.py --help` completes in `< 36 ms`, `cmd_list` uses `TaskDirectorySnapshot`, and dogfood twin parity + `[beta.10]`/`[beta.16]` tests pass.
- **AC-14**: `fileMayContainAllTokens` / `filesMayContainAllTokens` runs `<= 100 ms` across 669 sessions, `searchMemSessions("trellis channel")` runs `< 400 ms`, and differential parity across all 669 real local sessions reports **0 mismatches**.
- **AC-15**: All 14 child tasks post verified contract signatures & before/after benchmark tables to `perf-elevation-board` (`contracts-*` and `benchmarks-ledger`), and final merged branch passes `pnpm lint && pnpm typecheck && pnpm test`, `packages/cli/test/contracts/spec-invariants.test.ts`, `task.py spec-check --drift`, and `task.py workflow-check`.

## Out of Scope

- Background daemons, resident RPC servers, or persistent cache/index files for `trellis mem`.
- Artificial caps, row limits, or truncation limits that hide slow paths.
- Breaking changes to public `@mindfoldhq/trellis-core` exports, CLI flags, exit codes, or JSON schemas.
- Modifying `docs-site/`, `.idea/`, or the 12 pre-existing active tasks owned by `taosu` / `wumengye`.
