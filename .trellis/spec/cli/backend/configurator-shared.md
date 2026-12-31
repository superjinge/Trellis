# Configurator Shared Helpers

How `packages/cli/src/configurators/shared.ts` is structured: what it exports, what each helper guarantees, and when a platform configurator should reach for shared logic vs. write its own.

For per-platform integration mechanics (which directory each platform writes, which hooks each one registers), see `platform-integration.md`. This spec only covers the cross-cutting helpers.

---

## Overview

`configurators/shared.ts` exists to keep the per-platform configurators — one `configurators/<platform>.ts` per entry in `AI_TOOLS`, 21 of them — from independently re-implementing the same byte-for-byte rendering, write, and prelude-injection logic. Drift between configurators reliably becomes a bug:

- If two platforms render `{{PYTHON_CMD}}` differently, `trellis update`'s template-hash compare reports a phantom diff after every install.
- If two configurators that both write into `.agents/skills/` resolve `{{CMD_REF}}` per-platform, the last writer wins and clobbers the other (see `platform-integration.md` "Rule: `.agents/skills/` writes use `resolvePlaceholdersNeutral()`").
- If a platform's file set is described in two places, the two descriptions disagree and `trellis update` silently stops managing whichever file only one of them names (see "Template maps" below).

A helper belongs in `shared.ts` when (a) two or more configurators need the same behavior **or** (b) a single configurator needs the helper in **both** the init write path and the update collect path — putting it in shared.ts forces both to call the same code.

A helper does **not** belong in `shared.ts` when it encodes platform-specific formatting (e.g. Codex TOML agents, OpenCode plugin JSON, Kiro JSON agents). Those stay in the per-platform configurator.

---

## Split Topic Specs

- [Public Helper Roster & Template Maps](./configurator-shared/helpers-and-template-maps.md)
- [Placeholder Substitution, Cross-Configurator Invariants, Pitfalls & Tests](./configurator-shared/invariants-and-pitfalls.md)
