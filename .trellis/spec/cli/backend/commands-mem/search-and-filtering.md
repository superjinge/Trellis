# `tl mem` — Filtering, Cleaning, Search & Gaps

## Filtering & overlap semantics

The single most important invariant in `mem.ts`:

> **Sessions are filtered by interval overlap, not by single-point `created` comparison.**

### `inRange` vs `inRangeOverlap`

| Helper                              | Semantics                                                                                      | Use site                                               |
| ----------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `core/mem/filter.ts:inRange`        | Single-point: `f.since ≤ t ≤ f.until`. Pass-through if `iso` undefined or unparseable.         | Internal-only; **not used for session list filtering** |
| `core/mem/filter.ts:inRangeOverlap` | Interval: keep iff session lifetime `[start, end]` overlaps query window `[f.since, f.until]`. | Used by every `*ListSessions` function                 |

### Why overlap is mandatory

Long-lived sessions cross day boundaries. A Claude session created on 2026-04-01
but still receiving messages on 2026-04-05 must show up under
`--since 2026-04-03`. With single-point `inRange(created, f)` it would be
silently dropped despite being demonstrably active inside the window. Audit
trail: `task.05-08-mem-since-cross-day-filter`.

The historical Codex bug deserves a callout. The list function used to
short-circuit on `!inRange(tsFromName, f)` _before_ even reading the file —
plausible-looking optimization, but `tsFromName` is the session's **creation
time**, so a cross-day session was dropped solely because it started before
`--since`. This was removed; Codex now stats every file and applies overlap on
`[created, updated]`. The performance cost is one `fs.statSync` per Codex
rollout per list call, which is negligible compared to the JSONL parse already
happening.

**Rule**: when adding a new platform, both `start` and `end` go through
`inRangeOverlap`. Never short-circuit on a single timestamp. If a platform only
exposes one timestamp, pass it as both `start` and `end` — `inRangeOverlap` is
defined to handle that degenerate case.

### `sameProject` semantics

`core/mem/filter.ts:sameProject` returns true iff target is undefined (no scope),
or if `path.resolve(sessionCwd) === path.resolve(target)`, or if the session
cwd is a descendant directory (`startsWith(target + sep)`). Sessions whose cwd
is unknown are dropped under cwd scoping but kept under `--global`.

---

## Cleaning pipeline

Before any search or display, raw turn text passes through:

1. **`core/mem/dialogue.ts:stripInjectionTags`** — case-insensitive removal of
   `<tag>...</tag>` blocks for every entry in `INJECTION_TAGS`. Also strips
   AGENTS.md preamble (`^# AGENTS\.md instructions for...` until the next
   blank-line + capital/CJK boundary). Collapses runs of `\n` to `\n\n` and
   trims.
2. **`core/mem/dialogue.ts:isBootstrapTurn`** — applied AFTER tag stripping. Drops
   the entire turn (returns `null` from the per-platform builder) when:
   - `cleaned.startsWith("# AGENTS.md instructions for")`, OR
   - `originalLength > 4000` AND `cleaned` begins with `<INSTRUCTIONS>` (case
     insensitive). The size threshold avoids false-dropping a tiny user reply
     that happens to start with `<INSTRUCTIONS>`.
3. **Compaction handling** — Claude `isCompactSummary` and Codex `compacted`
   events both reset accumulated turns and replace them with synthetic
   `[compact …]` markers (see platform sections above).

### Why the pipeline matters for search

Once turns are cleaned, search reduces to **multi-token AND substring matching
on lowercased text** — `searchInDialogue` does not need a tokenizer or stemmer.
The cleaning pipeline is what makes plain `String.prototype.includes` viable:
Trellis / platform injection tags would otherwise dominate every match.

If you need to add a new injection tag (e.g. a new Trellis hook adds
`<my-new-tag>`), append it to the `INJECTION_TAGS` array and add a fixture-based
test. Do not write platform-specific stripping logic; the tag list is shared.

`INJECTION_TAGS` currently covers:

```
system-reminder, task-status, ready, current-state, workflow,
workflow-state, guidelines, instructions, command-name, command-message,
command-args, local-command-stdout, local-command-stderr,
permissions instructions, collaboration_mode, environment_context,
auto_compact_summary, user_instructions
```

`permissions instructions` (with a space) is intentional — Codex emits it
exactly that way.

---

## Search relevance scoring

`core/mem/search.ts:searchInDialogue` returns a `SearchHit` with per-role hit
counts and excerpts. `core/mem/search.ts:relevanceScore` is the ranker:

```
score(hit) = (3 * user_count + asst_count) / total_turns
```

### Weight rationale

- **User hits weighted ×3**: the user's own words anchor topic intent. An
  assistant repeating "session insight" twenty times in elaboration scores
  lower than the user mentioning it twice — assistant elaboration is downstream
  of what the user actually cared about.
- **Normalized by `total_turns`**: a tight 18-hit short session must outrank a
  sprawling 58-hit long session. Without normalization, every long session
  would dominate.

### Tie-breaking (`cmdSearch`)

```
1. score (descending)
2. raw count (descending)
3. updated ?? created (descending) — recency
```

### Excerpt selection

Within a turn, hit positions are scored by:

1. **Coverage** — distinct query tokens visible in the chunk (descending).
2. **Anchor rarity** — `1 / tokenFreq[anchorToken]` (descending). A chunk
   anchored on the rarest matching token best signals where the user actually
   talked about the topic; chunks anchored on common tokens (project name,
   "the") are mostly noise.
3. **Earliest start** — final stable tie-break.

Chunks come from `core/mem/search.ts:chunkAround` — paragraph-aligned by `\n\n`
on either side of the hit, falling back to a centered char window if the
natural paragraph exceeds `maxChars` (default `400`). Truncation is reported
via the `truncated` flag and surfaces as leading / trailing `…` in the snippet.

User-role excerpts are emitted **before** assistant excerpts in the final list
(see the `[...userExcerpts, ...asstExcerpts]` concatenation in
`searchInDialogue`). With `maxExcerpts = 3` (default), a turn with three user
hits and ten assistant hits will surface only user excerpts.

### Chunk dedup

`seenStarts` set prevents adjacent hit positions inside the same paragraph
from generating multiple overlapping excerpts. Two hits in one paragraph
collapse to one chunk.

---

## Sub-agent merging (`--include-children`)

OpenCode is the only platform with a native parent-child link
(the `parent_id` column on the SQLite `session` table). When
`--include-children` is set:

1. `core/mem/sessions.ts:buildChildIndex` walks the candidate list and builds a
   `Map<parent_id, descendants[]>` with **transitive flattening** — a parent
   maps to all descendants, not just direct children.
2. **Search**: `core/mem/sessions.ts:searchSessionWithChildren` concatenates the
   parent's cleaned dialogue with every descendant's cleaned dialogue and runs
   `searchInDialogue` once over the merged turn list. Scores reflect topic
   density across the entire sub-agent tree.
3. **Filter absorbed children**: any candidate whose `parent_id` is also in the
   candidate set is dropped from the result list — the parent already absorbs
   its hit.
4. **Context** (`cmdContext`): same merge; children turns are appended after
   parent turns in `extractDialogue` order; the count of merged children is
   surfaced in output.

Claude and Codex pass through unchanged — `parent_id` is undefined, so they
never absorb children.

---

## Boundaries — what `mem.ts` does NOT do

- **No live process attach**: only reads files already on disk. Sessions
  in-flight may be partially indexed (the JSONL is append-only, so reads are
  consistent at line granularity).
- **No global cross-cwd implicit search**: by default everything is cwd-scoped
  to `process.cwd()`. Cross-project queries require explicit `--global` or the
  `projects` subcommand to discover other cwds first.
- **No write path**: `mem` never modifies session files, indexes, or any other
  state. It is a strict reader.
- **No remote/cloud sync**: OpenCode's optional cloud sync is invisible here.
  Local OpenCode reading is also unavailable in 0.6.0-beta.4 (reverted — see
  the OpenCode section above).
- **No transitive dependency on Trellis runtime**: `core/mem/` does not import
  from `configurators/`, `migrations/`, `templates/`, or `.trellis/scripts`,
  and does not depend on the CLI package. It uses only
  `node:fs / node:path / node:os` — no `zod`, no `console.*`, no
  `process.exit`. The OpenCode native-dep path (`better-sqlite3`) was removed
  in 0.6.0-beta.4.
- **No OpenCode-style sub-agent linkage outside OpenCode**: even if a future
  Codex / Claude release exposes parent-child IDs, the current
  `buildChildIndex` only consults `s.parent_id`, which only OpenCode emits.
  Adding cross-platform sub-agent merging means extending `SessionInfo`.

---

## Search index gaps (known limitations)

`mem search` / `mem extract --grep` / `mem context --grep` operate on the
**cleaned dialogue text only** — user messages plus assistant `text` blocks,
post-`stripInjectionTags`. The following raw-JSONL fields are deliberately
excluded from the search index:

| Excluded field                              | Where it lives                              | Example value the index misses                 |
| ------------------------------------------- | ------------------------------------------- | ---------------------------------------------- |
| `tool_use.name`                             | Claude assistant blocks (`type:"tool_use"`) | `"Skill"`, `"Bash"`, `"Read"`                  |
| `tool_use.input.*`                          | same                                        | `{"skill":"res-literature-search","args":"…"}` |
| `tool_use.id`                               | same                                        | `toolu_01XYZ…`                                 |
| `tool_result.content`                       | Claude user blocks (`type:"tool_result"`)   | command stdout, file contents                  |
| `thinking` blocks                           | Claude assistant blocks (`type:"thinking"`) | extended-thinking text                         |
| Codex `payload.tool_call.*`                 | Codex events with `type:"tool_call"`        | similar tool metadata                          |
| Codex `payload.function_call_output.*`      | tool result events                          | function output                                |
| `cwd`, `gitBranch`, `version`, `entrypoint` | top-level event metadata                    | `feat/v0.6.0-beta`, `2.1.132`                  |

**User-visible consequence**: queries phrased in terms of _what tool / skill /
agent was invoked_ return false-negatives even when the conversation used that
tool heavily. For example, `tl mem search "Skill"` against a session that
called `Skill` 40 times will return 0 hits — the tool name lives in
`tool_use.name`, which is dropped at extraction time.

This is **by design**: the dialogue cleaner exists to make `String.includes`
relevance ranking work on conversational text. Indexing tool metadata would
flood every assistant turn with `Skill`/`Read`/`Bash`/`Edit`/etc. and destroy
signal-to-noise. The right tool for tool-usage queries is **raw `grep` over
the JSONL files**:

```bash
# What skills did this session invoke?
grep -oE '"name":"Skill","input":\{[^}]+\}' \
  ~/.claude/projects/-Users-…-Trellis/<session-id>.jsonl

# Cross-session skill usage in a project
grep -hoE '"skill":"[a-z0-9-]+"' \
  ~/.claude/projects/-Users-…-Trellis/*.jsonl | sort | uniq -c
```

**Decision rule** for choosing between `tl mem` and raw `grep`:

| Searching for                                                       | Tool                     |
| ------------------------------------------------------------------- | ------------------------ |
| User/assistant said something / discussed a topic / made a decision | `tl mem search`          |
| What tool / skill / agent / sub-agent was used                      | `grep` over JSONL        |
| Tool call frequency / parameters                                    | `grep` + `jq` over JSONL |
| Cross-session topic recall (concepts in dialogue)                   | `tl mem search`          |

A future enhancement could add an opt-in `--include-tools` flag to
`extractDialogue` that emits synthetic `[tool: <name>]` turns or surfaces
tool metadata as a separate result stream, but the current scope does not.
Document the limitation, point users at `grep`, do not silently lower
relevance quality on the conversational path.

---
