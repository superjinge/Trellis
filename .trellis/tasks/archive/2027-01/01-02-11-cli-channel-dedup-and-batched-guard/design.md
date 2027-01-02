# Design — `11-cli-channel-dedup-and-batched-guard`

- **Owning Modules & Locality**: `packages/cli/src/commands/channel/**` (strictly thin CLI shell over `@mindfoldhq/trellis-core/channel` per `trellis-core-sdk.md`).
- **Deletion Test**: Deleting CLI `store/watch.ts` and redundant `store/events.ts` reader removes ~200+ lines of duplicated logic with zero complexity leaking into callers.

## Technical Approach

1. **Via Negativa Store Cleanup**:
   - Point `supervisor/inbox.ts` and `wait.ts` directly at `watchChannelEvents` (or internal store seam exposed publicly by `@mindfoldhq/trellis-core/channel`).
   - Delete `packages/cli/src/commands/channel/store/watch.ts` and remove duplicate `readChannelEvents` / `readAllEvents` from `store/events.ts`.
2. **Parallel `O(1)` `channel list`**:
   - Replace `fs.readdirSync` + `statSync` + full `readFileSync` with `fs.readdirSync(dir, { withFileTypes: true })` + `Promise.all(names.map((n) => summarizeChannelHeadTail(...)))`.
3. **Single-Scan, Single-`ps` `guard.ts`**:
   - Collect all alive supervisor PIDs first across the bucket, then invoke `verifySupervisorProcesses(candidates)` **once** (1 `ps -p ... -o pid=,command=` call).
   - Return `remaining = initial.filter((w) => !killedIds.has(...))` without re-scanning the entire bucket when `cleanup.killed` already identified signaled supervisors.
