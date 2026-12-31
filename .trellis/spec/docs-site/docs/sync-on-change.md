# Docs-Site Sync Matrix

> When changing `packages/cli/src/templates/` or `packages/cli/src/migrations/`, check every matching trigger below in lockstep across both EN and ZH.

## Version Scope Gate

Match the edit path to the target release line — never leak beta behavior into root (Release):
- Stable / GA: root (`start/**`, `advanced/**`) + `zh/**`
- Beta: `beta/**` + `zh/beta/**`
- RC: `rc/**` + `zh/rc/**`

Before committing version-specific edits, grep the **opposite** tree for beta/new markers:

```bash
cd docs-site
rg -n "task-creation consent|codex-mode|<trellis-workflow>|planning artifact|`design\\.md`|`implement\\.md`" \
  start advanced guides zh/start zh/advanced zh/guides -g "*.mdx"
```

---

## Sync Triggers

### 1. Phase Structure (`templates/trellis/workflow.md`)
Sync (EN + ZH): `start/install-and-first-task.mdx` (Phase 1/2/3 walkthrough), `start/everyday-use.mdx` (lifecycle diagram + commands), `advanced/architecture.mdx`, `concepts/workflow.mdx` (if present).

Grep docs: `grep -rln "Phase 1\|Phase 2\|Phase 3\|phase-1\|phase-2\|phase-3\|workflow\.md" --include="*.mdx" | grep -v "release/\|changelog/\|blog/"`

**CRITICAL — Bare-number routing references in templates**: deleting/renumbering a step misses bare refs like `check passed → **3.1**`. Audit ALL of:
- `packages/cli/src/templates/common/commands/continue.md`
- `packages/cli/src/templates/common/bundled-skills/trellis-meta/references/customize-local/change-workflow.md`
- `packages/cli/src/templates/copilot/prompts/finish-work.prompt.md`
- `marketplace/workflows/{native,tdd,channel-driven-subagent-dispatch}/workflow.md`

```bash
grep -rnE "→ \*\*[0-9]\.[0-9]+\*\*|-> \*\*[0-9]\.[0-9]+\*\*|step [0-9]\.[0-9]+|Phase [0-9]\.[0-9]+|\*\*[0-9]\.[0-9]+\*\*" \
  packages/cli/src/templates/ marketplace/ --include="*.md" --include="*.toml" --include="*.prompt.md" | grep -v "/dist/"
```
Verify `python3 .trellis/scripts/get_context.py --mode phase --step <deleted>` returns `"Step not found"`, not a crash.

### 2. Platform Add / Remove / Rename (`AI_TOOLS`, `_SUBAGENT_CONFIG_DIRS`, `workflow.md`)
- **Add**: create `ai-tools/<platform>.mdx` (EN+ZH), update `ai-tools/index.mdx`, add nav entry to **both** `languages[0]` (en) and `languages[1]` (zh) in `docs.json`, update `start/install-and-first-task.mdx`, `advanced/multi-platform.mdx`, `advanced/appendix-d.mdx` (quirks). `release/` updates only at release-cut.
- **Remove / Rename**: delete `ai-tools/<platform>.mdx`, remove from `ai-tools/index.mdx`, `docs.json` (both langs), and the 3 pages above; document in `changelog/<version>.mdx`.
- Grep: `cd docs-site && grep -rln "<platform-name>" --include="*.mdx" --include="*.json"`

### 3. `task.py` Commands (`task.py`, `task_store.py`, `task_context.py`)
Sync (EN + ZH): `advanced/appendix-b.mdx` (subcommand table), `start/everyday-use.mdx` (lifecycle flow + examples), `advanced/appendix-c.mdx` (if `task.json` fields changed).
- Grep: `cd docs-site && grep -rln "task\.py <subcommand>\|`<subcommand>`" --include="*.mdx" | grep -v "release/\|changelog/"`

### 4. Skills (`templates/common/skills/`, `templates/{platform}/skills/`)
Sync (EN + ZH): `start/everyday-use.mdx` (skill table + sections), `advanced/appendix-b.mdx`, `start/install-and-first-task.mdx`, and Skill Routing tables matching `workflow.md`.
- Grep: `cd docs-site && grep -rln "trellis-<skill-name>" --include="*.mdx" | grep -v "release/\|changelog/\|blog/"`

### 5. JSONL / Task Metadata Schema
Sync (EN + ZH): `advanced/appendix-c.mdx` (`task.json` comments matching `task_store.py`), `start/everyday-use.mdx` (seeded/curated JSONL), `advanced/architecture.mdx`, `concepts/*.mdx`.
Keep contract aligned with `.trellis/spec/cli/backend/platform-integration.md`:
- `task.py create` writes empty `implement.jsonl`/`check.jsonl` on sub-agent platforms (neither file on skill-only platforms: Codex inline, Kilo, Antigravity, Devin).
- Curated row: `{"file": "<path>", "reason": "<why>"}`; rows without `file` skipped everywhere; legacy `{"_example": "..."}` rejected by `task.py validate` & PR preflight; empty jsonl is NOT ready.

### 6. Changelog & Migration
Every release updates (EN + ZH): `changelog/v<version>.mdx`, `docs.json` nav (both langs). Manifest `changelog` + `aiInstructions` under `packages/cli/src/migrations/manifests/` are authoritative. `release/` updates only at release-cut.

### 7. `.trellis/config.yaml` Template or Readers
Sync (EN + ZH, release + beta): `advanced/configuration.mdx` (keys, defaults, values, explicitly mark legacy keys absent from template), `advanced/appendix-a.mdx` (if file responsibility changed), `start/everyday-use.mdx` (if day-to-day affected), `changelog/v<version>.mdx`.
- Grep: `cd docs-site && grep -rln "config.yaml\|session_auto_commit\|codex.dispatch_mode\|update.skip" --include="*.mdx" --include="docs.json" | grep -v "node_modules/"`

---

## Bilingual Discipline & Audit

- Mirror every MDX edit in both EN and ZH (same filenames, headings, order; never translate code blocks); update both `docs.json` language entries.
- Orphan check:
  ```bash
  cd docs-site
  diff <(find . -name "*.mdx" -not -path "./zh/*" -not -path "./release/*" -not -path "./node_modules/*" | sed 's|^\./||' | sort) \
       <(find zh -name "*.mdx" | sed 's|^zh/||' | sort)
  ```
- **Non-triggers**: internal refactors with no user-visible change, bug fixes restoring documented behavior, test-only additions, manifest changes already in `changelog/v<version>.mdx`.
- **Audit**: run matching trigger grep(s) → inspect every hit → update EN + ZH → update `docs.json` for added/removed pages.
