# Style Guide

> Writing style and content standards for `docs-site/`.

## Voice, Structure & Formatting

| Aspect | Standard |
|--------|----------|
| Voice / Tense / Person / Mood | Direct, present tense, second person (`You can...`), imperative for steps (`Run ...`) |
| Page frontmatter | `title` (Title Case), `description` (< 160 chars) |
| Headings | Never H1 (frontmatter provides it); H2 major sections (Sentence case), H3 subsections, avoid H4 |
| Lists & code | Bullets for non-sequential items, numbers for steps; backticks for inline code, fenced blocks with language tags |
| Links & images | Valid internal/external links; descriptive alt text on every image |
| Prose | Short paragraphs (3–4 sentences); avoid vague adverbs (`simply`, `just`, `easily`); link prerequisites |

- **Technical architecture openings**: start with the system thesis grounded in concrete scope, modules, and SOT files (no audience storytelling like "this page is for contributors"). Walk the request/workflow path before listing components; link exhaustive field/path matrices to reference pages instead of duplicating them.
- **Content types**: Conceptual (what/why), Procedural (numbered steps), Reference (tables), Architecture (workflow-first → component recap).

---

## Changelog / Release Notes Voice

`changelog/v*.mdx` and `zh/changelog/v*.mdx` are operator/AI reference docs — match `kubectl` / Rust release notes, not marketing copy.

- Open each `###` entry with **one sentence** stating what changed, followed by concrete identifiers (paths, functions, flags, migrations) and tables/bullets/code blocks.
- No rhetorical questions, emotional framing, or narrative storytelling; use greppable **feature names** (not outcomes) identical across EN/ZH.
- **Length cap**: `≤ ~120 words` per `###` section.
- **Allowed top-level sections** (ordered, omit empty): `Enhancements`, `Bug Fixes`, `Internal` (only if user-observable), `Upgrade`.
- **Do NOT ship**: `## Tests` / test counts, internal-only refactors, or long `## Why` / `## Background` sections (put rationale in task PRD, blog post, or spec decision record).

---

## Source-of-Truth Discipline

Before writing or editing code-level docs (schemas, CLI tables, config fields, paths, defaults), treat prior docs as unverified and open the canonical source file first:

1. Identify the canonical source (e.g., `task_store.py`, `init.ts`, Zod schema) and link it.
2. Copy field order verbatim — do not alphabetize or reorder.
3. Quote source line numbers in commit messages for traceability.
4. Grep every writer before documenting lifecycle ("when populated"); never invent lifecycle events.
5. If multiple writers diverge, document all variants or document the canonical one and file a cleanup task — never hide divergence behind optimistic prose.

---

## JSONL Context Injection Examples

In docs, skills, commands, and templates, `implement.jsonl` / `check.jsonl` / `research.jsonl` entries MUST point to `.trellis/spec/**` or `{TASK_DIR}/research/**` — **never** raw source files (`src/...`, `packages/<pkg>/`). Sub-agents read code on demand; injecting source files wastes tokens, decays fast, and biases agents.

---

## Tombstone Sections: Delete, Don't Archive

When a feature is removed, delete its pages/sections and remove it from `docs.json` — never leave "Appendix X (removed)" tombstones. Put "what to do instead" in one place (release changelog or migration manifest `notes`), optionally linked from a single-release top-of-page `<Note>`, then drop the note next release. Redirect heavily linked URLs instead of keeping tombstones.

---

## Dual-Track Content & Source-Derived Facts

When maintaining both Release (stable) and Beta tracks:

- **Dual** (version-coupled, changes per release): `guide/` (`ch01`–`ch13`, `appendix-a`–`appendix-f`), `guide/index.mdx`, `index.mdx`, `changelog/` (EN & ZH = 4 `docs.json` nav blocks).
- **Single-source** (root only, never duplicate under `release/`): `use-cases/`, `showcase/`, `blog/`, `skills-market/`, `templates/`, `contribute/`.
- **Platform counts & layouts**: derive from the target git tag, NEVER from prior docs or the current working tree:
  ```bash
  git ls-tree v<version> packages/cli/src/configurators/ | grep '\.ts$' | grep -vE 'index|shared|workflow' | wc -l
  git show v<version>:packages/cli/src/configurators/<platform>.ts | head -60
  ```
- **Orphan changelogs**: delete any `release/changelog/*.mdx` absent from `docs.json`'s Release whitelist (Mintlify hides them from nav anyway).
- **GA bump**: copy `guide/` → `release/guide/` (EN + ZH), update all 4 `docs.json` nav blocks + version-switcher label, prune pre-release changelogs from `release/changelog/`.

---

## Quality Checklist

- [ ] Clear Title Case title; description < 160 chars; H2 > H3 hierarchy
- [ ] Tested code examples, valid links, image alt text, scannable layout
- [ ] Code-level claims traced verbatim to opened source file (and git tag for Release track)
- [ ] JSONL examples reference `.trellis/spec/**` or `{TASK_DIR}/research/**` only
- [ ] No tombstone sections for removed features
- [ ] Dual-track vs single-source placement verified (4 `docs.json` blocks consistent when dual)
- [ ] Platform counts verified via `git ls-tree v<version>`
