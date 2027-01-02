# Integration & Execution Plan — `physics-perf-elevation`

> **Status**: Phase 1 planning complete. Do **NOT** execute `task.py start` or create worktrees until the user explicitly approves starting Frontier 0 (`01`–`05`).

## Pre-Worktree Mandatory Check (`RULE[user_global]`)

Before creating the first `git worktree` in Phase 2:
1. Inspect main repo `.git/hooks/post-checkout`. If absent or missing `.idea/runConfigurations` sync, install an executable `post-checkout` hook triggering only on initial worktree checkout (`previous_head` all zeros and `is_branch_checkout = 1`), skipping the main repo, and copying `$main_repo_root/.idea/runConfigurations` into `$worktree_real/.idea/runConfigurations` while rewriting `$PROJECT_DIR$/../...` into absolute paths.
2. Check whether `.idea/runConfigurations/` is absent or non-temporary configs only live in `.idea/workspace.xml` (`RunManager`); export them to `.idea/runConfigurations/*.xml` if needed (never use `$USER_HOME$` inside Tomcat VM args).

## Frontier Execution Order

### Frontier 0 (Depth 0 — 5 Parallel Disjoint Worktrees)
Tasks: `01-mem-byte-scanner-and-tag-stripper`, `02-sqlite-btree-seek-and-lazy-columns`, `03-channel-lock-and-single-fd-append`, `04-python-git-and-session-context-pipeline`, `05-spec-and-workflow-validator-fastpath`.
1. Main coordinator starts approved frontier tasks (`task.py start <child>` sequentially) or dispatches isolated worktree branches.
2. Spawn channel workers on `perf-elevation-bus` with `--provider claude --as <child-slug> --cwd <worktree-path> --file <child>/prd.md --file <child>/design.md --file <child>/implement.md --jsonl <child>/implement.jsonl`.
3. Send dispatch brief via `trellis channel send perf-elevation-bus --as coordinator --to <child-slug> --stdin`.
4. Wait at barrier: `trellis channel wait perf-elevation-bus --as coordinator --kind done,turn_finished --from <slugs> --all --timeout 30m`.
5. Require each worker to publish verified signatures to its `contracts-*` thread and measured before/after tables to `benchmarks-ledger` on `perf-elevation-board`.
6. Merge verified Frontier 0 branches back to integration branch and confirm `pnpm --filter @mindfoldhq/trellis-core build && pnpm typecheck && pnpm test` before starting Frontier 1.

### Frontier 1 (Depth 1 — 5 Parallel Disjoint Worktrees)
Tasks: `06-mem-metadata-head-tail-listing`, `07-mem-simd-prefilter-and-parallel-search`, `08-channel-event-driven-watch-and-incremental-reducers`, `09-shared-hooks-zero-import-fastpath`, `10-task-store-and-queue-linear-scan-elimination`.
- Before coding, each worker pulls its upstream contract thread via `trellis channel thread perf-elevation-board <thread> --raw`.
- Follow the exact same dispatch -> wait -> contract/benchmark post -> merge -> verify loop.

### Frontier 2 (Depth 2 — 2 Parallel Disjoint Worktrees)
Tasks: `11-cli-channel-dedup-and-batched-guard` (consumes `08`), `12-cli-parallel-template-io-and-hash-pipeline` (consumes `05`).
- Execute, verify zero-caller proofs in `11`, benchmark full `init`/`update` corpus in `12`, post results to `benchmarks-ledger`, and merge.

## Per-Task Mandatory Engineering Gates (Phase 2)

- Run `GitNexus` `impact({target, direction: "upstream"})` before modifying any existing symbol; escalate `HIGH`/`CRITICAL` blast radius.
- Run `GitNexus` `detect_changes()` before committing each slice.
- Dispatch `trellis-check` (`Pass: final` + `Deep audit: required`) loading `code-review-expert` Headless Mode on every completed child task.
- Keep `active_task.py` untouched across all 12 tasks so zero conflict occurs with `08-05-session-identity-*` or `09-09-codex-session-fallback-isolation`.

## Final Parent Integration Verification Checklist

- [ ] All 12 child tasks checked, archived, and benchmark rows recorded in `perf-elevation-board` `benchmarks-ledger`.
- [ ] `pnpm lint && pnpm typecheck && pnpm test` green on merged branch.
- [ ] `pnpm --filter @mindfoldhq/trellis test test/contracts/spec-invariants.test.ts` green.
- [ ] `python3 ./.trellis/scripts/task.py spec-check --drift` and `python3 ./.trellis/scripts/task.py workflow-check` clean.
- [ ] All 13 measured AC thresholds (`AC-01` .. `AC-13`) verified with before/after numbers on Apple M1 Pro.
- [ ] Durable conventions updated in `.trellis/spec/` during Phase 3.3 (`trellis-update-spec`).
