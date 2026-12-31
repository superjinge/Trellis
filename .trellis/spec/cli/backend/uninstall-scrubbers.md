# Uninstall Scrubbers

Pure functions in `packages/cli/src/utils/uninstall-scrubbers.ts` that perform paragraph-level removal on shared config files (`settings.json`, `hooks.json`, `config.toml`, `package.json`) while leaving user-authored fields intact. Called only by `utils/managed-removal.ts:buildManagedRemovalPlan` (see `commands-uninstall.md`).

## Interface & Universal Invariants

```ts
interface ScrubResult {
  content: string;     // post-scrub text to write back
  fullyEmpty: boolean; // true → caller unlinks file instead of rewriting
}
```

- Hooks-shaped signature: `(content: string, deletedPaths: readonly string[], mode: "nested" | "flat") => ScrubResult` (`scrubHooksJson`).
- Self-contained signatures: `(content: string) => ScrubResult` (`scrubOpencodePackageJson`, `scrubPiSettings`, `scrubCodexConfigToml`).
- `AGENTS.md` / Copilot instructions use `scrubManagedMarkdownBlock` (strips `<!-- TRELLIS:START/END -->`, preserves outside content).

Universal invariants:
- **Malformed / unexpected shape:** parse error or non-plain-object root returns `{ content, fullyEmpty: false }` (never half-rewrite).
- **No throws, no I/O, no logging.** Pure functions only.
- **Canonicalized JSON output:** 2-space indent + trailing newline even when unchanged.
- **Idempotent:** `scrub(scrub(x)).content === scrub(x).content` (post-canonicalization).

## Per-Platform Scrubbers

### `scrubHooksJson` (8 platforms)

| Mode | Files | Schema |
|---|---|---|
| `"nested"` | `.claude/settings.json`, `.gemini/settings.json`, `.factory/settings.json`, `.codebuddy/settings.json`, `.qoder/settings.json`, `.codex/hooks.json` | `hooks.{Event}[{matcher?, hooks: [{command, ...}]}]` |
| `"flat"` | `.cursor/hooks.json`, `.github/copilot/hooks.json` | `hooks.{Event}[{command, ...}]` |

1. Remove top-level `statusLine` only if its command ends in the exact Trellis `.claude/hooks/statusline.py` path; preserve all other status lines.
2. Walk `root.hooks.{eventName}`, dropping entries whose command matches `deletedPaths` (drilling into inner `hooks` in `"nested"` mode).
3. Drop empty matcher blocks, empty event arrays, and empty `root.hooks`.
4. `fullyEmpty` iff `Object.keys(root).length === 0`. User keys (`env`, `model`, `permissions`, `version`) survive verbatim.

- **Last-token path matching (not substring):** `commandMatchesDeletedPath` extracts the trailing whitespace-delimited token (stripping surrounding `'`/`"`) and checks `=== p` or `endsWith("/" + p)`. Prevents deleting user hooks like `echo 'see .claude/hooks/session-start.py for context'`. Assumes emitted shape `<python-cmd> <manifest-relative-path>`; adding trailing args requires updating both configurator and matcher.
- **Command field fallback:** `getEntryCommand` reads `command`, then `bash`, then `powershell` (Copilot flat schema uses dual `bash`/`powershell` fields).

### `scrubOpencodePackageJson` (`.opencode/package.json`)

Deletes `dependencies["@opencode-ai/plugin"]`; drops `dependencies` if empty; `fullyEmpty` iff root has no keys.

### `scrubPiSettings` (`.pi/settings.json`)

Drops `enableSkillCommands`; filters exact strings `PI_TRELLIS_EXTENSION` (`"./extensions/trellis/index.ts"`), `PI_TRELLIS_SKILLS` (`"./skills"`), `PI_TRELLIS_PROMPTS` (`"./prompts"`) from `extensions`/`skills`/`prompts`; drops empty arrays; `fullyEmpty` iff root has no keys. Must stay in lockstep with the Pi configurator (no shared constant module yet).

### `scrubCodexConfigToml` (`.codex/config.toml`)

Line-based scrubber (avoids brittle TOML round-tripping):
- Derives current comment allowlist from `templates/codex/index.ts:getConfigTemplate`, merged with legacy template comment markers.
- Drops lines matching `/^\s*project_doc_fallback_filenames\s*=/`, comment lines whose inner text exactly matches the allowlist, and bare `#` lines.
- Inside `[agents]`, removes only `max_depth = 1` (optional trailing comment); keeps `[agents]` header if any other non-comment user key remains, otherwise drops the empty table.
- Collapses consecutive blank lines created by removals and trims trailing blanks.
- `fullyEmpty` iff no non-whitespace remains.

## Matching Mechanisms & Why No Block Markers

| Mechanism | Scrubber |
|---|---|
| Last-token match against `deletedPaths` | `scrubHooksJson` |
| Exact string match against hard-coded constants | `scrubOpencodePackageJson`, `scrubPiSettings` |
| Template-derived + legacy comment allowlist, `[agents].max_depth = 1`, fallback key regex | `scrubCodexConfigToml` |

`# BEGIN TRELLIS` / `# END TRELLIS` markers were rejected because JSON/TOML serializers do not reliably preserve inline comments inside arrays/objects. Trade-off: when a configurator changes an emitted path, key, or comment, the matching scrubber must update in lockstep and retain legacy matchers for at least one major version.

## Hash Gate & Boundaries

- **Not hash-gated:** scrubbers never check file hashes or `--force`. Upstream `buildManagedRemovalPlan` enforces manifest membership; `uninstall` removes manifest files whether user-edited or not. Hash-gated removal belongs in `migrations.md` (`safe-file-delete`).
- **MUST NOT:** touch filesystem, log, access other files, couple platforms, decide deletability directly, or throw.
- **Allowed:** canonicalize JSON indentation, collapse blank-line runs, drop sibling containers (`dependencies`, `hooks`, empty arrays) once emptied.

## Common Pitfalls

- **Configurator/scrubber drift:** changing an emitted path/field/comment without updating the scrubber leaks stale entries. Pair every change with a configure → scrub → `fullyEmpty` regression test.
- **Partially edited Codex comments:** per-line exact match removes unchanged Trellis lines and keeps edited lines (intentional; cannot distinguish typo from customization).
- **Hook commands with trailing args:** last-token matching fails if flags follow the script path; scan all tokens if that ever changes.
- **Formatter-rewritten `config.toml`:** treated as user-customized (strict allowlist); workaround is `trellis init` then `trellis uninstall`.
- **Missing `deletedPaths`:** TypeScript enforces the argument; `buildManagedRemovalPlan` passes `Object.keys(hashes)`. Hooks targeting scripts outside the manifest are intentionally preserved.
- **Calling outside manifest gate:** never scrub files solely by shape without manifest membership.

## Test Conventions

Pure-function unit tests in `packages/cli/test/utils/uninstall-scrubbers.test.ts` (no tmpdirs/fs):
- Per scrubber: pure Trellis (`fullyEmpty: true`), mixed (user content preserved, `fullyEmpty: false`), user-only, empty, malformed (unchanged + `fullyEmpty: false`, no throw), idempotency.
- `scrubHooksJson`: echo/comment mentioning deleted path preserved; Copilot `bash` field matched; multi-path removal; both `"nested"` and `"flat"` modes; exact Trellis `statusLine` removed vs user `statusLine` kept.
- `scrubCodexConfigToml`: full template → empty incl. `[agents].max_depth = 1`; sibling user key in `[agents]` preserved; user keys above/below preserved; edited comment line preserved.
- `scrubPiSettings` / `scrubOpencodePackageJson`: user array entries / deps preserved.
- Integration: `commands/uninstall.ts` init → uninstall round-trip per platform (see `commands-uninstall.md`).

## Known Maintenance Follow-ups

- Generalize `commandMatchesDeletedPath` if launcher flags/wrappers are ever added.
- Share `PI_TRELLIS_*` constants between Pi configurator and scrubber.
- Add lockstep regression coverage whenever `[agents].max_depth = 1` or other non-comment template assignments change.
- Retain explicit legacy matchers for at least one major version on any future path change.

Related: `commands-uninstall.md`, `migrations.md`, `platform-integration.md`.
