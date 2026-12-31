# Cross-Layer Thinking Guide

Most bugs happen at layer boundaries, not within layers. Before implementing cross-layer changes:

1. **Map data flow**: `Source → Transform → Store → Retrieve → Transform → Display`.
2. **Identify boundaries**: API ↔ Service, Service ↔ DB, Backend ↔ Frontend, Host CLI ↔ Hook ↔ Script, Component ↔ Component.
3. **Define contracts**: exact input/output formats, validation owner, and error behavior at each boundary.

## Common Mistakes

- **Implicit format assumptions**: always convert explicitly at boundaries (dates, separators, encodings).
- **Scattered validation**: validate once at the entry point.
- **Leaky abstractions**: each layer knows only its neighbors.
- **Private payload parsers**: never let multiple consumers cast raw JSONL/RPC/config events inline. Give one owner the type definitions, type guards/normalization from `unknown`, metadata projections, and replay reducers.

## Core Checklist

- Before: mapped data flow, boundaries, formats, and single validation owner.
- After: edge cases (`null`, empty, invalid), boundary error handling, round-trip integrity, consumers import shared decoders/projections, derived state references source event IDs (`seq`, `id`, `version`) instead of inventing a second cursor.

## Cross-Platform Template Consistency

Command templates exist across multiple platforms (`.md` and `.toml`). After modifying any command template:
- Locate all copies: `find packages/cli/src/templates/*/commands/trellis/ -name "<command>.*"`.
- Update every platform copy (for Gemini TOML, adjust `\\` vs `\` continuations and triple-quoted strings).
- Run `/trellis:check-cross-layer` to confirm parity.

## Generated Runtime Template Upgrade Consistency

Files like `.trellis/workflow.md` are both docs and runtime inputs (parsed by `get_context.py`, `workflow_phase.py`, SessionStart, per-turn hooks). After modifying one:
- Identify every runtime parser that reads it, including syntax outside managed tag blocks (e.g. platform markers).
- Test both fresh `init` AND versioned `update` from an older `.trellis/.version` pristine fixture — partial block merges can leave stale markers outside `[workflow-state:*]`.
- Update the backend spec owning the runtime contract.

## Versioned Documentation Boundary

Source paths, `docs.json` navigation, and the version selector must target the same release line:
- Stable: `docs-site/{start,advanced,...}` and `docs-site/zh/{start,advanced,...}`
- Beta: `docs-site/beta/**` and `docs-site/zh/beta/**`
- RC: `docs-site/rc/**` and `docs-site/zh/rc/**`
- Check `docs.json` maps the same paths and grep the opposite tree for release-line terms so beta content never leaks into root release paths.

## Mode-Detection Probe Checklist

When probing remote resources to choose a mode (e.g. marketplace vs direct download):
- Run the probe in ALL paths (interactive, `-y`, `--flag` shortcuts).
- Distinguish 404 from transient errors; transient errors abort/retry and never silently switch modes.
- Reset shared caches/prefetched data when switching sources.
- Consume the full HTTP response (or stream-parse) — never parse a fixed-size prefix (e.g. `read(4096)`) as complete JSON.
- Verify composite identifiers keep every field in exact order (e.g. `provider:repo/path#ref`).
- Ensure shortcut action functions use probe-quality fetchers rather than catch-all wrappers that turn timeouts into "not found".

## Event Log / Projection Boundary

For append-only logs (`CLI input → writer → events.jsonl → reader → filter → reducer → display`):
- Register new event kinds in the central taxonomy with a typed variant/guard at the event layer.
- Normalize array/object input fields centrally; assign `seq` / `id` only in the writer.
- Filters and reducers consume the typed guard; display consumes reducer output or typed events (never raw JSON casts).
- Add a regression test proving history replay and live filtering share the same filter model.

Create flow docs when a feature spans 3+ layers, multiple teams, complex formats, or repeat bug classes.
