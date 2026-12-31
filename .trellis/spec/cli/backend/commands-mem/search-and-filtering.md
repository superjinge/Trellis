# `tl mem` — Filtering, Cleaning, Search & Gaps

## Filtering & Overlap Semantics

> **Filter sessions by interval overlap `[start, end]` vs `[f.since, f.until]`, never single-point `created`.**

- `core/mem/filter.ts:inRange`: internal single-point check (`f.since <= t <= f.until`; passes undefined/unparseable). **Not** for session list filtering.
- `core/mem/filter.ts:inRangeOverlap`: interval overlap used by every `*ListSessions` function so cross-day sessions survive `--since`. If a platform exposes only one timestamp, pass it as both `start` and `end`.
- **Codex rule**: never short-circuit on filename `tsFromName` (creation time) before statting the file for `updated`.
- `core/mem/filter.ts:sameProject`: true iff target is undefined, `path.resolve(sessionCwd) === path.resolve(target)`, or descendant (`startsWith(target + sep)`). Unknown cwd is dropped under cwd scoping, kept under `--global`.

---

## Cleaning Pipeline

Raw turn text passes through three steps so plain multi-token AND substring matching works without a tokenizer:

1. **`core/mem/dialogue.ts:stripInjectionTags`**: case-insensitive removal of `<tag>...</tag>` blocks for `INJECTION_TAGS` plus AGENTS.md preamble (`^# AGENTS\.md instructions for...` to next blank-line + capital/CJK boundary); collapses `\n` runs to `\n\n` and trims. Add new tags to the shared array (no platform-specific stripping):
   ```
   system-reminder, task-status, ready, current-state, workflow,
   workflow-state, guidelines, instructions, command-name, command-message,
   command-args, local-command-stdout, local-command-stderr,
   permissions instructions, collaboration_mode, environment_context,
   auto_compact_summary, user_instructions
   ```
   (`permissions instructions` intentionally contains a space to match Codex.)
2. **`core/mem/dialogue.ts:isBootstrapTurn`** (AFTER tag stripping): drops turn when `cleaned.startsWith("# AGENTS.md instructions for")` OR (`originalLength > 4000` AND `cleaned` starts with `<INSTRUCTIONS>`, case-insensitive).
3. **Compaction**: Claude `isCompactSummary` / Codex `compacted` replace prior turns with synthetic `[compact …]` markers.

---

## Search Relevance & Excerpts

`core/mem/search.ts:relevanceScore`:

$$
\text{score}(\text{hit}) = \frac{3 \cdot \text{user\_count} + \text{asst\_count}}{\text{total\_turns}}
$$

- User hits weighted ×3 (anchor intent over assistant elaboration), normalized by `total_turns` so dense short sessions beat sprawling ones.
- Tie-break (`cmdSearch`): `score` desc → raw count desc → `updated ?? created` desc.
- Excerpt ranking inside a turn: (1) distinct query token coverage desc, (2) anchor rarity `1 / tokenFreq[anchorToken]` desc, (3) earliest start.
- `core/mem/search.ts:chunkAround` aligns on `\n\n` paragraphs, falling back to centered window when `> maxChars` (default `400`, sets `truncated` → `…`).
- User excerpts precede assistant excerpts (`[...userExcerpts, ...asstExcerpts]`, default `maxExcerpts = 3`). `seenStarts` deduplicates hits in the same paragraph.

---

## Sub-Agent Merging (`--include-children`)

OpenCode-only (`session.parent_id`):
1. `core/mem/sessions.ts:buildChildIndex` transitively maps `parent_id → descendants[]`.
2. `searchSessionWithChildren` merges parent + descendants dialogue and runs `searchInDialogue` once.
3. Absorbed children (whose `parent_id` is in the candidate set) are dropped from results.
4. `cmdContext` appends children turns after parent turns and reports merged count.

Claude/Codex/Pi have no `parent_id` participation.

---

## Boundaries

- Strict read-only: no live process attach, no writes, cwd-scoped unless `--global`, no cloud sync.
- `core/mem/` uses only `node:fs` / `node:path` / `node:os` — no `zod`, `console.*`, `process.exit`, CLI imports, or Trellis runtime imports (`configurators/`, `migrations/`, `templates/`, `.trellis/scripts`).

## Known Search Index Gaps

Search indexes cleaned conversational text only. Deliberately excluded raw fields: `tool_use.{name,input,id}`, `tool_result.content`, `thinking`, Codex `payload.tool_call.*` / `payload.function_call_output.*`, and event metadata (`cwd`, `gitBranch`, `version`, `entrypoint`). Queries like `tl mem search "Skill"` return 0 hits by design — use raw `grep` / `jq` over JSONL for tool/skill invocations, frequencies, and parameters.
