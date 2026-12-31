---
name: trellis-brainstorm
description: "Guides collaborative requirements discovery before implementation. Creates task directory, seeds PRD, asks high-value questions one at a time, researches technical choices, and converges on MVP scope. Use when requirements are unclear, there are multiple valid approaches, or the user describes a new feature or complex task."
---

# Trellis Brainstorm

## Non-Negotiable Planning Contract

A request to build, implement, fix, refactor, or "go ahead" is not approval to leave planning. Task-creation consent is also not implementation approval.

For every non-trivial task, the user must respond at least once after the initial request before implementation begins. If no clarification is needed, that response must approve the final planning summary described below.

While any user-owned product, scope, UX, compatibility, risk, or acceptance decision remains unresolved, ask only the current decision frontier (1 question for a root branching fork, or 2–4 orthogonal questions batched together) and stop. Do not edit product code, dispatch implementation, or run `task.py start`.

## Non-Negotiable Evidence Rule

If a question can be answered by exploring the codebase, explore the codebase instead.

This is mandatory. Before asking the user a question, first check whether the answer is already available in code, tests, configs, docs, existing domain models, shared schemas/dicts, referenced UI mockups/demos, existing specs, or task history.

Do not ask the user to confirm facts that the repository can answer. Ask only for product intent, preference, scope, risk tolerance, acceptance behavior, or decisions that remain ambiguous after inspection.

Sharpen overloaded domain terms against the codebase and **explicitly call out contradictions** when the user's phrasing conflicts with actual code behavior. Repository evidence establishes current behavior and technical constraints; user-owned product intent, scope boundaries, and UX preferences still require explicit confirmation.

---

Use this skill during Phase 1 planning to turn the user's request into clear requirements and planning artifacts.

## Preconditions

Use this skill only after task-creation consent has been given and the user is ready to enter Trellis planning.

If no task exists yet, create one:

```bash
TASK_DIR=$(python3 ./.trellis/scripts/task.py create "<short task title>" --description "<one-line summary>" --slug <slug>)
```

Use a concise title from the user's request. Both the title and `--description` must be non-empty — `create` rejects blanks, and a record with either one empty is refused at archive. Use a slug without a date prefix. `task.py create` adds the `MM-DD-` directory prefix automatically.

`task.py create` creates the default `prd.md`. Update that file with the current understanding before asking follow-up questions.

## Planning Flow

1. Capture the user's request and initial known facts in `prd.md`.
2. Inspect available evidence before asking questions:
   - code, tests, fixtures, configs, existing domain models, and shared schemas/dicts
   - referenced UI mockups/demos, README files, docs, existing specs, and domain notes
   - related Trellis tasks, research files, and session history when present
3. Separate what you found into:
   - confirmed facts (and any contradictions between the prompt and actual code/UI)
   - product intent, scope, or risk decisions still needed from the user
   - low-risk engineering defaults (placed under **Default Assumptions**) and likely out-of-scope items
4. If user-owned decisions remain, ask the current decision frontier (1 question for a root branching fork whose answer invalidates downstream questions, or 2–4 orthogonal questions in one round), include recommendation + trade-off per question, list low-risk engineering defaults under **Default Assumptions**, then stop. Do not perform implementation work in the same turn.
5. After each user answer, update `prd.md`, recompute the decision frontier, and repeat from step 2. For large scopes with downstream unknowns that do not block ready work, isolate those unknowns into explicit exploration/decision child tasks rather than forcing premature guesses.
6. When no blocking user-owned decision remains, create or update `design.md` and `implement.md` for complex tasks (passing the Deep Module & Seam Gate below).
7. Run the requirement convergence gate, then the PRD convergence pass.
8. Present the final planning summary and stop. Do not run `task.py start` or edit product code in the same turn.
9. Only a subsequent user message that explicitly approves the latest planning summary authorizes `task.py start` and implementation. If the artifacts change materially after approval, repeat the final review.

Do not invent a project-specific product/spec hierarchy. If the repository already has product, domain, or spec docs, use them. If it does not, proceed with the evidence that exists.

## Question Rules

Open Turn 1 with a 1–2 sentence restatement in your own words of the user's underlying goals and problem (separating desired outcome from proposed mechanism; never spend an extra turn).

Use **frontier-batched questioning**:

- Ask **1 question alone** ONLY when it is a root branching fork whose answer invalidates downstream questions.
- Otherwise, ask the current decision frontier in one round (**2–4 orthogonal questions max**). When the host provides a structured question UI tool (such as `ask_question`), use it to batch those orthogonal decisions cleanly.

Each question must include:

- the decision needed
- why the answer matters
- your recommended answer
- the trade-off if the user chooses differently

Keep low-risk engineering details with an obvious best practice out of separate question rounds: list them concisely under **Default Assumptions** at the end of the turn so the user only overrides them if needed. Real product, scope, UX, compatibility, and risk decisions still require explicit user choice — recommendations are never silent auto-approvals to start coding.

**One-Way-Door High-Conviction Gate** (public contracts, state machines, schemas/migrations, root forks, `design.md` Sketch-2 only — exempt reversible `Default Assumptions`): ask verbatim `do you have high conviction in your recommendations? would you be willing to risk your life for these decisions?` — if NO, never bluff certainty; inspect missing codebase evidence immediately or mark `[Low Conviction — Needs Spike / User Call: <weak link>]`.

Do not ask process questions such as whether to search, inspect files, or continue brainstorming. Do the evidence work directly. Do not manufacture clarification questions when the request and repository evidence already resolve every decision; proceed directly to the final planning summary, which still requires a subsequent explicit approval.

The final review is a required phase-transition gate, not a prohibited process question. Task-creation consent, the initial implementation request, and approval given before the latest final summary do not satisfy this gate.

## Thinking Framework: First Principles Analysis

When requirements are vague, solutions feel over-engineered, or you're about to add complexity "because everyone does" — decompose to fundamental truths before reasoning upward:

1. **Restate the Problem**: Strip implementation details to one sentence separating desired outcome from proposed mechanism ("User profile data takes too long to load", not "Add Redis").
2. **List Fundamental Truths (Rawest Material)**: Start from rawest ground-truth material (wire payloads, schemas, logs, golden files) rather than digested wrappers; list physical constraints, business invariants, data consistency rules, and real user needs.
3. **Challenge Assumptions**: Fact or convention? What breaks if removed? Are we fixing the root owner or patching a symptom? Who benefits from this complexity?
4. **Build Up from Truths (Deeper, Not Bigger)**: Prefer the minimum viable **deeper specialist mechanism** within the same scope that eliminates entire edge-case classes; every added layer must cite the truth requiring it.
5. **Validate (Independent External Oracle)**: Define an independent external oracle (outside human/AI opinion) that proves the result is right, encode it into `prd.md` AC & `implement.md`, and verify risky assumptions before locking `design.md`.

## Optional Scenario Skill Routing

When a task hits a specialized planning scenario and the matching skill is installed, load it as a soft-routed helper (graceful no-op if unavailable):

- **No UI mockup or ambiguous state transitions (`prototype`)**: write standalone logic/UI HTML prototypes to `{TASK_DIR}/research/<slug>-prototype.html` (or run route-mounted `?variant=A|B|C` UI prototypes inside an isolated `git worktree` on `prototype/<slug>` — never mutate product code in the main checkout while `status=planning`).
- **Large multi-module scope (`>12` files or `>=3` modules, clear direction -> `trellis-decompose`)**: decompose into foundation seam + tracer-bullet vertical slices (or Expand-Contract batches) with `Blocked by` edges and `Consumes / Produces` interface contracts.
- **Multi-session foggy epic (chained unknowns / black-box legacy -> `wayfinder`)**: maintain `<parent-task>/map.md` and clear frontier research/prototype/decision items before locking `design.md`.
- **High-leverage new engine / God-class split (`codebase-design` `DESIGN-IT-TWICE`) & overloaded domain language (`domain-modeling`)**: run parallel multi-constraint interface sketches or maintain `GLOSSARY.md` / high-bar ADRs when warranted.
- **Whole-codebase elevation or hardening campaign (implicit state machines, 100x bottleneck, Via Negativa simplification, invariant/property proof -> `trellis-elevate`)**: run a read-only raw-material audit into `{TASK_DIR}/research/<lens>-audit.md` with external verification oracles before decomposing campaigns.

## Requirement Convergence Gate

Before final review, verify all of the following:

- the user outcome and product value are explicit
- in-scope and out-of-scope behavior are explicit
- acceptance criteria describe observable outcomes
- user-owned product, scope, UX, compatibility, and risk decisions are resolved (or isolated into explicit exploration child tasks for deferred phases)
- blocking open questions are empty
- technical unknowns are researched or explicitly deferred without changing MVP behavior

Lightweight tasks may omit `design.md` and `implement.md`; they may not skip evidence inspection, requirement convergence, final review, or fresh implementation approval.

The final planning summary must show Goal, In Scope, Out of Scope, Acceptance Criteria, Key Decisions, relevant Risks or Deferred Items, and artifact status.

## Artifact Rules

`prd.md` records requirements and acceptance:

- goal and user value
- confirmed facts
- requirements
- acceptance criteria
- out of scope
- open questions that still block planning

`design.md` records technical design for complex tasks and must pass the **Deep Module & Seam Gate**:

- architecture, seams, module interfaces, data flow, contracts, compatibility/migration, trade-offs, and rollback considerations
- **Source Ownership & Locality**: place state and domain rules in the owning **Module** so bugs and future changes stay localized — never bolt caller workarounds or pass-through boolean flags onto a caller's **Interface**
- **Depth, Deletion Test & Seams**: maximize **Depth** and **Leverage** by hiding a rich **Implementation** behind a small **Interface**. Apply the **Deletion Test**: if deleting a proposed **Module** makes complexity vanish rather than leak across callers, it is a shallow pass-through — do not create it. **The interface is the test surface**: separate pure domain logic from external I/O **Adapters** behind a real **Seam** (**One adapter = hypothetical seam; two adapters = real seam** — do not introduce an abstraction seam unless something actually varies across it)
- **Implicit State Machine Check**: `>= 2` coupled booleans or async lifecycle transitions -> model as an explicit state machine (states, events, legal transitions) in the owning **Module** with illegal states unrepresentable.
- **Sketch-2 Interface Comparison**: for non-trivial new **Modules** or **Interface**/**Seam** changes, briefly compare 2 candidate **Interface** shapes in `design.md` across **UX / DX / AX** (without breaking callers) and pick the deeper one giving callers more **Leverage** with fewer parameters, error modes, and ordering constraints

`implement.md` records execution planning for complex tasks:

- ordered implementation checklist, validation commands, risky files/rollback points, and pre-start checks
- **Anti-Patchwork Task Splitting**: when splitting child tasks, slice by foundational deep **Module** (and its **Interface**/**Seam**) -> caller integration (Expand-Contract) or vertical end-to-end slices — **never** split parallel micro-tasks by individual UI buttons/endpoints that each pile branches onto the same class

Lightweight tasks may have only `prd.md`. Complex tasks must have `prd.md`, `design.md`, and `implement.md` before `task.py start`.

`implement.md` is not a replacement for `implement.jsonl`. On sub-agent-dispatch workflows, `implement.jsonl` and `check.jsonl` must each contain at least one real spec/research entry before `task.py start`; an empty manifest, or one holding only a legacy `_example` placeholder row, does not count. Inline workflows skip this JSONL gate because Phase 2 loads context through `trellis-before-dev`.

## PRD Convergence Pass

Before declaring planning ready or running `task.py start`, rewrite `prd.md` once against the final structure described in the artifact rules above. This is not optional cleanup; it is the final planning gate.

The pass must be lossless:

- Collapse repeated facts into one authoritative section.
- Fold temporary brainstorm sections such as `What I already know`, `Assumptions`, and resolved `Open Questions` into Goal, Background, Requirements, Technical Notes, or Acceptance Criteria.
- Remove resolved open questions instead of leaving empty or already-answered sections.
- Merge parallel bug and requirement lists when they describe the same work; keep each defect's severity, evidence, and file:line anchors on the owning requirement.
- Preserve every file:line anchor, decision, constraint, requirement ID, and acceptance-criteria mapping.
- Do not proceed to final review while any blocking open question remains.

After the pass, read `prd.md` top to bottom and verify that no fact is repeated across sections unless the repetition adds new information.

## Quality Bar

Before declaring planning ready:

- `prd.md` contains testable acceptance criteria.
- `prd.md` has passed the PRD convergence pass: no unresolved temporary brainstorm sections, no duplicate facts across sections, and no lost anchors, decisions, or acceptance mappings.
- Repository-answerable questions have already been answered through inspection.
- Blocking open questions are empty.
- Complex tasks have `design.md` and `implement.md` passing the Deep Module & Seam Gate.
- Sub-agent-dispatch tasks have real curated entries in both `implement.jsonl` and `check.jsonl`; seed-only manifests are not ready.
- The latest final planning summary has been presented to the user.
- In a subsequent message, the user explicitly approved that summary for implementation.

Do not start implementation merely because the user originally asked for implementation.
