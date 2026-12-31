# Docs-Site Release Lifecycle

> Directory layout, transition scripts, and `docs.json` followups across `docs-site/` release states.

## Layout & Version Path Invariant

| Target line | Edit path | Do NOT edit |
|-------------|-----------|-------------|
| Stable / GA (default) | `docs-site/{start,advanced,...}` | `beta/**`, `rc/**` |
| Active Beta | `docs-site/beta/{start,advanced,...}` | root `{start,advanced}` |
| Active RC | `docs-site/rc/{start,advanced,...}` | root `{start,advanced}` |
| ZH Stable / Beta / RC | `docs-site/zh/{,beta/,rc/}{start,advanced,...}` | opposite tree |

Non-versioned trees (`blog/`, `showcase/`, `contribute/`, `skills-market/`, `templates/`, `use-cases/`, `marketplace/`, `concepts/`, `essentials/`, `api-reference/`, `ai-tools/`, `guides/`, `snippets/`, `images/`, `logo/`) live at root only and apply to every version.

The MDX path + matching `docs.json` version block (never the rendered dropdown label) is the sole source of truth for scope. Landing beta content in root is a release-docs incident.

**Pre-commit audit**: inspect `cd docs-site && git diff --name-only --cached`, then grep the opposite tree for version-specific markers:

```bash
rg -n "task-creation consent|codex-mode|<trellis-workflow>|planning artifact|`design\\.md`|`implement\\.md`" \
  start advanced guides zh/start zh/advanced zh/guides -g "*.mdx"
```

---

## Lifecycle States & Scripts

```
T0 release-only  (versions: ["Release"]; root/)
  └─ docs-beta-start.sh  → T1 release + beta  (root/ + beta/)
       └─ docs-beta-to-rc.sh → T2 release + rc  (root/ + rc/)
            └─ docs-promote.sh → T3 release-only  (rc/ promoted to root/, rc/ deleted)
```

All three scripts in `docs-site/scripts/` are **content-only** — they never touch `docs.json` or the banner:

| Script | Transition | Trigger / Action |
|--------|------------|------------------|
| `docs-beta-start.sh` | T0 → T1 | Before `pnpm release:beta` (`.0`): copies `start/`, `advanced/`, `index.mdx` root → `beta/` (mirrors `zh/`) |
| `docs-beta-to-rc.sh` | T1 → T2 | Before `pnpm release:rc` (`-rc.0`): `git mv beta rc` (+ `zh/`), replaces `@beta` → `@rc` inside `rc/*` |
| `docs-promote.sh` | T2 → T3 | Before `pnpm release:promote`: prefers `rc/` over `beta/`, overwrites root (+ `zh/`), `git rm` dev tree |

Subsequent patches (`-beta.1`, `-rc.1`, …) run **no script**: just add `changelog/v<version>.mdx` (EN + ZH), prepend to `docs.json` pages list, and bump navbar `href`.

### Manual `docs.json` Followups (EN + ZH)

| After | Required edits |
|-------|----------------|
| `docs-beta-start.sh` | Add `"Beta"` block to `versions[]`, add banner, bump beta install cmds to `@beta` |
| `docs-beta-to-rc.sh` | Rename `"Beta"` → `"RC"`, rewrite page paths `beta/* → rc/*`, update banner |
| `docs-promote.sh` | Standard flow (do NOT imitate the one-time 0.5.0 inverted flip that renamed `RC` → `Release`): (1) delete `banner`, (2) drop `RC` version block, (3) set `Release.default = true`, (4) prepend `changelog/v<NEW_GA>` and `zh/changelog/v<NEW_GA>` to `Release` Changelog list, (5) set `navbar.links[label=Changelog].href` to `/changelog/v<NEW_GA>` |

---

## Dual-Package Promote & Pre-Ship Verify

- `@mindfoldhq/trellis` and `@mindfoldhq/trellis-core` ship in lockstep; `bump-versions.js promote` rewrites both `package.json` files and replaces `workspace:*` with the exact version. Always run `release-preflight verify-packed-cli` before `pnpm release:promote`.
- Before cutting GA, run a multi-angle pre-ship check covering bundled skills (no stale `@beta`), migration manifest (exact shipped skill list), EN/ZH changelogs, `docs.json`, root content, preflight, tests, dogfood, and npm readiness.

---

## Gotchas

- **`docs.json` does not auto-update**: missing followups cause 404s on version dropdown clicks. Always verify locally with `mintlify dev` before pushing.
- **Stale navbar Changelog `href`**: patch commits prepend to nav lists but routinely forget the top-bar link; always fix it in the GA promote PR.
- **Sticky banner**: scripts don't auto-bump version strings inside the RC banner; keep it version-generic or bump manually.
- **MDX `<Note>`/`<Warning>` closing tags must sit at column 0**: prettier auto-indents closing tags after lists, breaking Mintlify (`Expected closing tag </Note> after end of listItem`). De-indent manually and verify with `mintlify dev`.
- **Overlapping RC + GA prep**: `git stash push -u -m "GA promote prep"` → cut RC → `git stash pop`; resolve the expected `docs.json` conflict by keeping `v<GA>` first, then `v<rc.X>`, then older entries.
