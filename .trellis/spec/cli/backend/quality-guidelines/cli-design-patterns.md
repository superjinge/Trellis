# Quality Guidelines — CLI Design & String Sanitization Patterns

## CLI Design Patterns

### Explicit Flags Beat Convenience Flags
Check explicit flags (`--cursor`, `--codex`, `--opencode`) BEFORE `-y` / `--yes`. `-y` means "skip interactive prompts", never "ignore my explicit flags" or "skip required network probes".

### Non-Interactive Batch Flags Must Not Prompt
Flags that express explicit consent (`--force`, `--skip-all`, `--create-new`, command-specific `--yes`) must bypass BOTH per-file conflict prompts AND final `Proceed?` confirmations (prevents CI `ERR_USE_AFTER_CLOSE`).

- `trellis update --force` / `--skip-all` / `--create-new`: resolve conflicts + skip final `Proceed?` (even on no-ops).
- `trellis update --migrate` alone: may still prompt for modified migrations and final confirm.
- `trellis update --dry-run`: returns before any prompt, backup, or write.
- Required tests: integration test asserting `inquirer.prompt` is never called under `update({ force: true })` (plus existing file-outcome tests), and closed-stdin smoke test `node packages/cli/dist/cli/index.js update --force --migrate`.

```typescript
const batchMode = options.force || options.skipAll || options.createNew;
if (!options.dryRun && !batchMode) {
  await inquirer.prompt([{ name: "proceed", message: "Proceed?" }]);
}
```

### Data-Driven Configuration
Define repeating option sets in a single `as const` metadata array (`key`, `name`, `defaultChecked`) to drive flag parsing, interactive choices, and defaults from one source of truth.

### Auto-Detect Probes Run in ALL Paths
If a mode decision depends on a remote resource (e.g., marketplace `index.json` vs direct download), run the probe in `-y` mode too — otherwise non-interactive runs silently take the wrong branch. If a marketplace requires explicit selection under `-y`, print an error directing the user to `--template` and return.

### Preserve All Parsed Fields & Reset Shared State
- When reassembling composite identifiers (`provider:repo#ref`), verify every parsed field is preserved (don't silently drop `#ref`).
- Reset shared mutable state on branch/context switch (e.g., `fetchedTemplates = []` when switching registries) so downstream guards reflect the current source.

### Never "Warn and Continue" on Mode Decisions
Warn-and-continue is only valid for optional degraded data. If a probe fails (network/auth error), abort or loop back — falling through to direct-download mode causes corruption.

### Registry Probe & Download Must Share Backend

```typescript
type RegistryBackend = "http" | "git";
interface RegistryProbeResult {
  templates: SpecTemplate[];
  isNotFound: boolean; // true ONLY when valid path has no index.json
  backend: RegistryBackend;
  error?: RegistryBackendError;
}
```

| Condition | Result |
|-----------|--------|
| `index.json` parses | `templates.length > 0`, `isNotFound: false`, `backend` set |
| Valid path, no `index.json` | `templates: []`, `isNotFound: true`, `backend` set |
| Auth failure / login-page HTML / network error | `isNotFound: false`, `error` set — abort or loop back |
| Path outside repo root / missing Git ref | `path-not-found` / `ref-not-found` error |

Always pass `probe.backend` into `downloadTemplateById(..., probe.backend)` (or re-probe) — a successful Git probe does not prove HTTP/giget access. Tests must verify `backend: "http"` vs `"git"`, git-backed download output, and that auth/ref/path/invalid-json errors never set `isNotFound: true`.

---

## String Sanitization: Never Greedy-Strip Quotes

Python `raw.strip('"').strip("'")` eats nested/mixed quotes (`"echo 'hello'"` → `echo  hello`). Remove at most ONE matching outer pair:

```python
def _unquote(s: str) -> str:
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    return s
```

TypeScript equivalent: `match[1].trim().replace(/^['"]|['"]$/g, "")`. Always test with nested/mixed inputs: `"it's here"`, `'say "hi"'`, `"echo 'hello'"`.

---

## User Input Parsing: Enumerate Formats First

Before implementing URL, path, or identifier parsers, write an explicit format table in a code comment covering:
- Protocol variants (giget prefix, HTTPS, SSH `git@`, `ssh://`)
- Explicit branch between public vs self-hosted domains (never assume all SSH is self-hosted or only 3 public hosts exist)
- Optional port, `.git` suffix, trailing `/`, subdir, ref/branch, and subgroup

Write a test per row — never assume HTTPS coverage implies SSH coverage.
