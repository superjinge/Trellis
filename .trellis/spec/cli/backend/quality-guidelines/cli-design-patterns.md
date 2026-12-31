# Quality Guidelines — CLI Design & String Sanitization Patterns

## CLI Design Patterns

### Explicit Flags Take Precedence

When a CLI has both explicit flags (`--tool`) and convenience flags (`-y`), explicit flags must always win:

```typescript
// Bad: -y overrides explicit flags
if (options.yes) {
  tools = ["cursor", "claude"]; // Ignores --codex, --opencode!
} else if (options.cursor || options.codex) {
  // Build from flags...
}

// Good: Check explicit flags first
const hasExplicitTools = options.cursor || options.codex || options.opencode;
if (hasExplicitTools) {
  // Build from explicit flags (works with or without -y)
} else if (options.yes) {
  // Default only when no explicit flags
}
```

**Why**: Users specify explicit flags intentionally. The `-y` flag means "skip interactive prompts", not "ignore my other flags".

### Scenario: Non-Interactive Batch Flags Must Not Prompt

#### 1. Scope / Trigger

- Trigger: any command that accepts batch-resolution flags such as `--force`,
  `--skip-all`, `--create-new`, or a command-specific `--yes`.
- Reason: these flags are explicit consent for non-interactive execution. A
  later confirmation prompt can crash CI or smoke tests when stdin is closed.

#### 2. Signatures

- `trellis update --force`
- `trellis update --skip-all`
- `trellis update --create-new`
- `trellis update --force --migrate`
- `update({ force?: boolean, skipAll?: boolean, createNew?: boolean, migrate?: boolean })`

#### 3. Contracts

- `--force`, `--skip-all`, and `--create-new` resolve file conflicts without
  per-file prompts.
- The same flags also bypass the final `Proceed?` confirmation prompt.
- `--migrate` alone may still prompt for modified migration entries and final
  confirmation.
- `--dry-run` must return before any mutation or confirmation prompt.
- A no-op update with batch flags must still complete without touching
  `inquirer.prompt`.

#### 4. Validation & Error Matrix

| Condition | Required behavior |
|-----------|-------------------|
| `update --force --migrate` in non-TTY shell | exits 0 or a domain error; never crashes with readline/inquirer lifecycle errors |
| `update --force` with modified template | overwrites, updates hash, no prompt |
| `update --skip-all` with modified template | preserves file, no prompt |
| `update --create-new` with modified template | writes `.new`, no prompt |
| `update --migrate` without batch flag | may prompt interactively |
| `update --dry-run` | no prompt, no backup, no writes |

#### 5. Good/Base/Bad Cases

- Good: `node dist/cli/index.js update --force --migrate` can run as a smoke
  test with closed stdin and either update files or report already up to date.
- Base: `trellis update --migrate` in a terminal asks the user how to handle
  modified migrated files.
- Bad: `--force` resolves file conflicts but still asks `Proceed?`, then
  crashes in CI with `ERR_USE_AFTER_CLOSE`.

#### 6. Tests Required

- Integration test that clears the `inquirer.prompt` mock after setup and
  asserts `update({ force: true })` does not call it.
- Existing force/skip/create-new tests must continue to assert file outcomes.
- Real CLI smoke test after build:
  `node packages/cli/dist/cli/index.js update --force --migrate`.

#### 7. Wrong vs Correct

##### Wrong

```typescript
if (!options.dryRun) {
  await inquirer.prompt([{ name: "proceed", message: "Proceed?" }]);
}
```

##### Correct

```typescript
const batchMode = options.force || options.skipAll || options.createNew;
if (!options.dryRun && !batchMode) {
  await inquirer.prompt([{ name: "proceed", message: "Proceed?" }]);
}
```

### Data-Driven Configuration

When handling multiple similar options, use arrays with metadata instead of repeated if-else:

```typescript
// Bad: Repetitive if-else
if (options.cursor) tools.push("cursor");
if (options.claude) tools.push("claude");
if (options.codex) tools.push("codex");
// ... repeated logic, easy to miss one

// Good: Data-driven approach
const TOOLS = [
  { key: "cursor", name: "Cursor", defaultChecked: true },
  { key: "claude", name: "Claude Code", defaultChecked: true },
  { key: "codex", name: "Codex", defaultChecked: false },
] as const;

// Single source of truth for:
// - Building from flags: TOOLS.filter(t => options[t.key])
// - Interactive choices: TOOLS.map(t => ({ name: t.name, value: t.key }))
// - Default values: TOOLS.filter(t => t.defaultChecked)
```

**Benefits**:
- Adding a new tool = adding one line to TOOLS array
- Display name, flag key, and default are co-located
- Less code duplication, fewer bugs

### Auto-Detect Modes Must Probe in ALL Code Paths

When a CLI auto-detects mode (e.g., marketplace vs direct download) by probing a resource, the probe must run in **every** code path that uses the result — including `-y` (non-interactive) mode:

```typescript
// Bad: Probe only runs in interactive mode
let templates: Item[] = [];
if (!options.yes) {
  templates = await fetchIndex(url); // Only interactive probes
}
// -y mode: templates stays [], falls through to direct mode
// Bug: marketplace registries silently downloaded as raw directory

// Good: Probe in all paths that need the result
if (options.template) {
  selectedTemplate = options.template; // Explicit: no probe needed
} else if (!options.yes) {
  // Interactive: probe + show picker
  const result = await probeIndex(url);
  // ...
} else if (registry) {
  // -y mode with registry: still need to probe
  const result = await probeIndex(url);
  if (result.templates.length > 0) {
    // Marketplace requires selection — can't auto-select in -y mode
    console.error("Use --template to specify which template");
    return;
  }
}
```

**Why**: The `-y` flag means "skip interactive prompts", not "skip network operations". If a mode decision depends on a remote resource, the probe must happen regardless of interactivity.

### Don't Drop Fields When Reconstructing Composite Identifiers

When a structured object is parsed into parts and later reassembled, include **all** parsed fields:

```typescript
// Bad: ref is parsed but dropped when rebuilding
const registry = parseSource("gh:org/repo/path#develop");
// registry = { provider: "gh", repo: "org/repo", ref: "develop", ... }
const repoSource = `${registry.provider}:${registry.repo}`;
// Result: "gh:org/repo" — ref "develop" is lost, defaults to "main"

// Good: Include all relevant fields
const repoSource = `${registry.provider}:${registry.repo}#${registry.ref}`;
// Result: "gh:org/repo#develop"
```

**Prevention**: When building a string from a parsed object, review the object's fields and verify each one is either included or explicitly irrelevant.

### Don't: "Warn and Continue" for Mode-Detection Logic

When code decides which mode to run based on a probe result, a warning + continue is functionally equivalent to no fix at all:

```typescript
// Bad: Warning prints but code still falls through to wrong mode
if (!probeResult.isNotFound) {
  console.log(chalk.yellow("Warning: network issue, attempting direct download"));
}
// Falls through → downloads marketplace root as spec directory

// Good: Abort or loop back — never silently switch modes
if (!probeResult.isNotFound) {
  console.log(chalk.red("Could not reach registry. Check connection and retry."));
  return; // or: continue (loop back to picker)
}
```

**Why**: "Warn and continue" is appropriate for **degraded functionality** (missing optional data). It is **not** appropriate for **mode decisions** — the wrong mode causes data corruption, not just degraded UX.

### Convention: Reset Shared State on Branch Switch

When user input or control flow changes context (e.g., switching from official marketplace to a custom source), reset any shared state that was populated by the previous context:

```typescript
// Bad: fetchedTemplates still has official marketplace results
registry = parseRegistrySource(customSource);
// fetchedTemplates.length > 0 → direct-download guard never fires!

// Good: Reset before entering new context
registry = parseRegistrySource(customSource);
fetchedTemplates = []; // Clear stale data from previous source
```

**Why**: Shared mutable state across branches is a silent bug factory. The later guard (`registry && fetchedTemplates.length === 0`) depends on `fetchedTemplates` reflecting the *current* source, not a previous one.

### Scenario: Registry Probe and Download Must Share Backend

#### 1. Scope / Trigger

When a CLI registry flow probes one backend to decide marketplace vs direct-download mode, and then downloads content later, the chosen backend is part of the control-flow contract. This applies to `trellis init --registry`, especially private/self-hosted Git registries.

#### 2. Signatures

```typescript
type RegistryBackend = "http" | "git";

interface RegistryProbeResult {
  templates: SpecTemplate[];
  isNotFound: boolean;
  backend: RegistryBackend;
  error?: RegistryBackendError;
}
```

#### 3. Contracts

- `backend` records which implementation produced the probe result.
- `isNotFound: true` means the registry path exists but has no `index.json`; it may enter direct-download mode.
- `error` means the probe failed and must not enter direct-download mode.
- Download functions that receive a registry must either use the probe's `backend` or re-probe before downloading.

#### 4. Validation & Error Matrix

| Condition | Result |
|---|---|
| `index.json` exists and parses | `templates.length > 0`, `isNotFound: false`, `backend` set |
| No `index.json` at a valid registry path | `templates: []`, `isNotFound: true`, `backend` set |
| Auth failure / invalid login-page JSON / network failure | `isNotFound: false`, `error` set, abort or loop back |
| Template path outside repo root | `path-not-found` error |
| Git ref missing | `ref-not-found` error |

#### 5. Good/Base/Bad Cases

- Good: private GitLab probe uses local Git credentials and download copies from the same Git checkout strategy.
- Base: public registry probe uses HTTP and download uses the existing HTTP/giget path.
- Bad: probe succeeds through Git, but download rebuilds a raw/giget URL and fails authentication.

#### 6. Tests Required

- Probe test for public registry remains `backend: "http"`.
- Probe test for self-hosted/SSH registry returns `backend: "git"`.
- Download test passes a prefetched template plus `registryBackend: "git"` and verifies filesystem output.
- Failure tests assert auth/ref/path/invalid-json errors do not set `isNotFound: true`.

#### 7. Wrong vs Correct

```typescript
// Wrong: backend choice is lost after probe
const probe = await probeRegistryIndex(indexUrl, registry);
const template = probe.templates.find((t) => t.id === selected);
await downloadTemplateById(cwd, selected, strategy, template, registry);

// Correct: download uses the same backend that proved access during probe
const probe = await probeRegistryIndex(indexUrl, registry);
const template = probe.templates.find((t) => t.id === selected);
await downloadTemplateById(
  cwd,
  selected,
  strategy,
  template,
  registry,
  undefined,
  probe.backend,
);
```

**Why**: Authentication and reachability are backend-specific. A successful Git probe only proves Git access; it does not prove raw HTTP or giget access.

---

## String Sanitization Patterns

### Never Use `str.strip()` to Remove Surrounding Quotes

Python's `str.strip(chars)` removes **all matching characters from both ends greedily** — it is NOT "remove one pair of surrounding quotes":

```python
# Bad: Greedy strip eats nested quotes
value = raw.strip('"').strip("'")
# "echo 'hello'" → strip('"') → echo 'hello' → strip("'") → echo  hello
#                                                               ^^^^ BROKEN!

# Good: Remove exactly one layer of matching outer quotes
def _unquote(s: str) -> str:
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ('"', "'"):
        return s[1:-1]
    return s

value = _unquote(raw)
# "echo 'hello'" → echo 'hello'  ✓
```

In TypeScript, the equivalent safe pattern:

```typescript
// Bad: No quote handling at all
const value = match[1].trim();
// "path" → still has quotes

// Good: Regex removes exactly one from each end
const value = match[1].trim().replace(/^['"]|['"]$/g, "");
```

**Why this matters**: When parsed values are passed to `shell=True` (subprocess) or used as file paths, corrupted quotes cause shell injection-style errors or silent path mismatches.

**Rule**: Always test string sanitization with nested/mixed quote inputs: `"it's here"`, `'say "hi"'`, `"echo 'hello'"`.

---

## User Input Parsing: Exhaustive Format Enumeration

When writing functions that parse user-provided URLs, paths, or identifiers with multiple valid formats, **enumerate all input forms BEFORE writing code**.

### The Pattern

Create a format table covering every combination of:
- Protocol variants (HTTPS, SSH `git@`, `ssh://`)
- Known vs unknown domains
- Optional suffixes (`.git`, trailing `/`)
- Optional components (port, subdir, ref/branch, subgroup)

```markdown
| # | Format | Example | Expected Behavior |
|---|--------|---------|-------------------|
| 1 | giget prefix | `gh:org/repo` | Native provider |
| 2 | Public HTTPS | `https://github.com/org/repo` | Auto-convert to gh: |
| 3 | Public SSH | `git@github.com:org/repo` | Auto-convert to gh: |
| 4 | Self-hosted HTTPS | `https://git.corp.com/org/repo` | Detect host, map to gitlab: |
| 5 | Self-hosted SSH | `git@git.corp.com:org/repo` | Detect host, map to gitlab: |
| 6 | ssh:// protocol | `ssh://git@host:port/org/repo` | Extract host (strip port) |
| 7 | HTTPS with port | `https://host:8443/org/repo` | Include port in host |
| ... | ... | ... | ... |
```

### Why This Matters

**Lesson from Issue #87 → self-hosted GitLab fix**: The initial fix for HTTPS URLs assumed "only 3 public domains exist". The self-hosted fix then assumed "all SSH URLs are self-hosted" — breaking `git@github.com:org/repo`. Each fix was correct for its target scenario but introduced a new blind spot. Exhaustive enumeration prevents this.

### Rules

1. **List ALL valid input forms** before implementing — not just the ones reported in the issue
2. **Test each form explicitly** — don't assume "if HTTPS works, SSH works too"
3. **Public vs self-hosted must be an explicit branch** — never assume one category covers all inputs
4. **Write the format table in a code comment** at the top of the parsing function

---
