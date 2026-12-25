---
name: trellis-spec-bootstrap
description: "Bootstrap or audit-and-refresh project-specific Trellis coding specs with a platform-neutral single-agent workflow. Use when creating .trellis/spec guidelines from scratch, running periodic spec drift audits (`spec-check --drift`), refreshing stale or contradictory specs after major refactors, analyzing a codebase with GitNexus, ABCoder, or source inspection, and keeping .trellis/spec accurate without placeholder text."
---

# Trellis Spec Bootstrap

Use this skill to create or maintain `.trellis/spec/` guidelines from the real codebase. One capable agent owns the full loop: narrow or analyze the repository, update or reshape the spec boundaries, and verify the result. The workflow does not depend on a specific host, CLI, or agent brand.

## Choose Your Mode

Select the mode that matches the current state of `.trellis/spec/`:

- **Bootstrap Mode (greenfield / initial fill)** — Use after `trellis init`, when `.trellis/spec/` is empty or still holds generic templates, or when restructuring the whole spec tree for a new repository layout.
- **Audit & Refresh Mode (existing specs / anti-drift patrol)** — Use when `.trellis/spec/` is already populated and you want to prevent spec rot:
  - `python3 ./.trellis/scripts/task.py spec-check --drift` flags stale specs, dead code references, overlapping `paths:` globs, placeholders, or budget issues.
  - After major refactors, architecture migrations, or module renames.
  - During periodic spec hygiene passes (for example every 2–4 weeks).
  - When you notice cross-file contradictions between `index.md`, `guides/`, `AGENTS.md`, and detail specs.
  - Read [references/spec-audit-refresh.md](references/spec-audit-refresh.md) and follow its 4-step targeted loop instead of blindly re-reading the entire spec tree.

## Bootstrap Mode Workflow

1. Confirm Trellis is initialized and inspect the current `.trellis/spec/` tree.
2. Analyze the repository architecture with the best available tools: GitNexus, ABCoder, language tooling, and direct source reads.
3. Decompose the spec work by package and layer only when that reflects the actual codebase.
4. Fill or reshape the spec files with concrete patterns, file paths, examples, and anti-patterns from the project.
5. Verify with `python3 ./.trellis/scripts/task.py spec-check --strict --drift` that the final specs are internally consistent and contain no template placeholders.

## Reference Routing

| Need | Read |
|------|------|
| Periodic drift audit and targeted spec refresh | [references/spec-audit-refresh.md](references/spec-audit-refresh.md) |
| Repository architecture analysis | [references/repository-analysis.md](references/repository-analysis.md) |
| Spec work decomposition and task planning | [references/spec-task-planning.md](references/spec-task-planning.md) |
| Writing high-signal Trellis spec files | [references/spec-writing.md](references/spec-writing.md) |
| GitNexus and ABCoder MCP setup | [references/mcp-setup.md](references/mcp-setup.md) |

## Operating Rules

- Treat templates as starting points, not contracts. Delete, rename, split, or add spec files when the repository calls for it.
- Prefer source-backed rules over generic advice. Every important recommendation should point at a real file or repeated local pattern.
- In Audit & Refresh Mode, start from deterministic `spec-check --drift --json` candidates and index files; do not waste context blindly reading healthy specs.
- Keep execution single-owner by default. Optional helper agents are an implementation detail, not a requirement or user-visible dependency.
- Do not write platform-specific instructions unless the target project already standardizes on that platform.
- Do not leave placeholder text, empty headings, or copied boilerplate in `.trellis/spec/`.

## Done Criteria

- `.trellis/spec/` describes the project as it exists now.
- Each relevant package or layer has practical coding guidance with real examples.
- Non-applicable template sections and obsolete rules are removed or refreshed in place.
- `index.md` files match the final spec file set and agree with root project rules (`AGENTS.md`).
- `python3 ./.trellis/scripts/task.py spec-check --strict` passes with 0 hard errors, and any remaining `--drift` warnings are resolved or explicitly reported.
