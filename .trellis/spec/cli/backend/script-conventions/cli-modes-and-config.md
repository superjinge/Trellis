# Script Conventions — CLI Modes, Output Parsing & Config Helpers

## CLI Mode Extension Pattern

### Design Decision: `--mode` for Context-Dependent Output

When a script needs different output for different use cases, use `--mode` (not separate scripts or additional flags).

**Example**: `get_context.py` serves two modes:
- `--mode default` — full session runtime (DEVELOPER, GIT STATUS, RECENT COMMITS, CURRENT TASK, ACTIVE TASKS, MY TASKS, JOURNAL, PATHS)
- `--mode record` — focused output for record-session (MY ACTIVE TASKS first with emphasis, GIT STATUS, RECENT COMMITS, CURRENT TASK)

```python
parser.add_argument(
    "--mode", "-m",
    choices=["default", "record"],
    default="default",
    help="Output mode: default (full context) or record (for record-session)",
)
```

### Session Context Git Contract

#### 1. Scope / Trigger

`common/session_context.py` must probe the Trellis root with
`git rev-parse --is-inside-work-tree` before rendering root Git status.
This applies to default text, default JSON, record text, and record JSON.

#### 2. Signatures

```python
def _collect_root_git_info(repo_root: Path) -> dict
def _collect_package_git_info(
    repo_root: Path,
    discover_unconfigured: bool = False,
) -> list[dict]
```

#### 3. Contracts

Root Git JSON includes `isRepo`, `branch`, `isClean`, `uncommittedChanges`,
and `recentCommits`.

When the root is a Git worktree, default and record text modes render:

```text
## GIT STATUS
Branch: <branch>
Working directory: <state>

## RECENT COMMITS
...
```

When the root is not a Git worktree, context must not render synthetic root
values such as `Branch: unknown`, `Working directory: Clean`, or `(no commits)`.
It must render:

```text
## GIT STATUS
Root is not a Git repository.
Run Git commands from the package repository paths listed below.

## RECENT COMMITS
Root has no Git commit history because it is not a Git repository.
```

For non-Git roots, JSON must set `isRepo: false`, `branch: ""`, and
`isClean: false` so consumers do not interpret the root as a clean repository.

Package repository sections are appended after root context. Configured
`packages.<name>.git: true` entries are authoritative. If the root is not a Git
repo and no configured package repos are available, runtime may fall back to the
bounded child-repository scan documented in `directory-structure.md`.

#### 4. Validation & Error Matrix

| Condition | Behavior |
|---|---|
| Root `rev-parse --is-inside-work-tree` succeeds | Render root branch/status/log |
| Root probe fails | Render explicit non-Git-root note; skip root status/log commands |
| Configured `git: true` package has `.git` | Render package status/log |
| Configured package path lacks `.git` | Skip that package |
| Root is not Git and configured package repos are empty | Run bounded child repo discovery |
| Fewer than two child repos are discovered | Do not infer polyrepo layout |

#### 5. Good/Base/Bad Cases

- Good: root is Git; output is unchanged from the normal root Git status.
- Base: root is not Git but `packages.*.git: true` is configured; output gives
  the root note, then package repo sections.
- Bad: root is not Git and output says `Branch: unknown` or
  `Working directory: Clean`.

#### 6. Tests Required

- Text context: root non-Git with configured `git: true` package.
- Record context: same non-Git-root rendering as default text mode.
- Runtime fallback: root non-Git with multiple unconfigured child repos.
- JSON context: root non-Git has `isRepo: false` and `isClean: false`.

#### 7. Wrong vs Correct

Wrong:

```text
## GIT STATUS
Branch: unknown
Working directory: Clean
```

Correct:

```text
## GIT STATUS
Root is not a Git repository.
Run Git commands from the package repository paths listed below.
```

**When to add a new mode** (not a new script):
- Output is a subset/reordering of the same data
- The underlying data sources are shared
- The difference is in presentation, not in data fetching

---

## Parsing Structured Command Output

### CRITICAL: Preserve Semantic Whitespace

Many CLI tools encode status information in leading/trailing whitespace characters. **Never blindly `.strip()` before parsing.**

**Example — `git submodule status` output format**:

```
 abc1234 path/to/submodule (v1.0)     ← space prefix = initialized
-def5678 path/to/other (v2.0)         ← minus prefix = not initialized
+ghi9012 path/to/modified (v3.0)      ← plus prefix = modified (out of sync)
```

```python
# BAD — .strip() removes the leading space that means "initialized"
status_line = status_out.strip()
prefix = status_line[0]  # Reads commit hash char, not status prefix!

# GOOD — parse the raw line, then strip individual fields
raw_line = status_out.rstrip("\n")  # Only remove trailing newline
if not raw_line:
    continue
prefix = raw_line[0]               # ' ', '-', or '+'
rest = raw_line[1:].strip()        # Now safe to strip the rest
commit_hash = rest.split()[0]
```

**General rule**: When a command's output uses positional formatting (columns, prefixes, fixed-width fields), parse the structure first, then clean up individual values.

**Other commands with semantic whitespace**:
- `git status --porcelain` — two-char status prefix (`XY`)
- `git diff --name-status` — tab-separated with status prefix
- `docker ps --format` — column-aligned output

---

## Config helpers

All keys in `.trellis/config.yaml` MUST be read through `common/config.py`
(or `common/trellis_config.py` for hooks that cannot import the full task
helpers). Both go through one parser chain:

```
_load_config(repo_root)                      # config.py
read_trellis_config(repo_root)               # trellis_config.py
  -> parse_simple_yaml(content, source)      # trellis_config.py — the only copy
    -> _strip_inline_comment(value)
    -> _unquote(value)
```

This is a load-bearing chain. Any new key added to `.trellis/config.yaml`
must flow through it — do not write a custom reader, even a "small" one.

**`parse_simple_yaml` lives in `trellis_config.py` and nowhere else.**
`config.py` imports it. The direction is forced: `trellis_config.py` imports
nothing from the package, because hooks copy it out as a single standalone
file, while `config.py` depends on `paths.py`. The two modules previously
carried byte-equivalent copies of all five parser functions with only
`config.py`'s under test — a drift hazard with no upside. A second copy is a
regression, and `regression.test.ts` asserts `config.py` has none.

### Supported YAML subset, and what happens outside it

Every parsed value is a **string** — the parser does no type coercion, so
`false` arrives as `"false"` and `2000` as `"2000"`. Accessors coerce (see
below). Supported: `key: value`, nested mappings by indentation, `- ` lists of
scalars, whole-line and inline `#` comments, one layer of matching quotes.

Anything outside that subset is **named on stderr against the file and line,
and skipped** — it is never parsed into a plausible-looking wrong value:

| Construct | Was | Is |
|-----------|-----|-----|
| Mapping inside a list (`- name: cli` / `  path: x`) | `path` hoisted to a **top-level** key — a nested key silently becoming a root key | Warned, skipped; the parent dict is untouched |
| Block scalar (`notes: \|`) | `{"notes": "\|"}` — marker stored as the value, body dropped | Warned, key and body skipped |
| Anchor / alias / merge key / flow collection | stored as the literal string `&b`, `*b`, `[a, b]` … | Warned, skipped |

Only **unquoted** scalars are inspected, so `cmd: "a | b"` is still the string
the user wrote. A well-formed config produces no output at all.

`_load_config` is fail-open in both modules: an unreadable file returns `{}`
silently, and a parse *exception* (e.g. `RecursionError` from a pathologically
nested file) warns once and returns `{}`. A malformed config must never take
down `task.py create` — that asymmetry existed until 0.6.x, where `config.py`
caught only `(OSError, IOError)` around a call that could raise anything.

### Anti-pattern: custom YAML reader that bypasses `_strip_inline_comment`

Symptom: a value like `key: value  # comment` parses as `value  # comment`
or as `value` plus garbage, depending on the reader's `.split("#")` /
`.strip()` strategy. Tests that don't use the inline-comment form pass; live
configs with the `# explanation` annotation in `templates/trellis/config.yaml`
break silently.

Two near-misses worth remembering:

- `codex.dispatch_mode` originally had its own ad-hoc YAML reader. A
  `# default` comment on the user's config silently broke dispatch routing.
- `task.py create` must read `codex.dispatch_mode` through
  `get_codex_dispatch_mode()` before deciding whether `.codex/` should seed
  `implement.jsonl` / `check.jsonl`. A missing key defaults to `auto`;
  an invalid explicit value falls back to `inline` (with a stderr warning),
  not `auto`.
- `session_auto_commit` (0.5.11) almost shipped with a one-line
  `config.get(...).strip()` reader before being routed through
  `get_session_auto_commit`.

Both were fixed by deleting the custom reader and routing through
`_load_config` + a typed accessor.

### Pattern: typed accessor on top of `_load_config`

```python
# common/config.py
DEFAULT_SESSION_AUTO_COMMIT = True

def get_session_auto_commit(repo_root: Path | None = None) -> bool:
    config = _load_config(repo_root)
    raw = config.get("session_auto_commit", DEFAULT_SESSION_AUTO_COMMIT)
    return coerce_config_bool(
        raw, DEFAULT_SESSION_AUTO_COMMIT, "session_auto_commit"
    )
```

Each new key gets its own `get_<key>` accessor. The accessor owns:

1. The default constant (named `DEFAULT_<KEY>`, exported alongside the
   accessor).
2. Type coercion (string → bool / int / list as appropriate).
3. Fallback-with-stderr-warn on invalid values. Config errors must NOT
   raise — a bad config line should not block scripts.

### Pattern: boolean tolerance

**Every boolean config value goes through `coerce_config_bool(value, default,
label)`.** It accepts native YAML `true` / `false` plus the case-insensitive
string aliases `true / false / yes / no / 1 / 0 / on / off`; anything else
falls back to `default` with a stderr warning naming `label`.

This breadth matters because the simple YAML parser does not coerce
`true`/`false` to native bool — values arrive as strings. A reader that only
checks `raw is True` misses every quoted-or-unquoted string variant the user
naturally writes.

One helper, not one per key. The failure mode is not a missing alias, it is
two accessors disagreeing about the same word: `_is_true_config_value`
(reading `packages.*.git`) accepted only the literal `"true"` while
`get_session_auto_commit` accepted the full set, so `git: yes` silently meant
**false** — the opposite branch, no warning, in the accessor that decides
whether a package is its own git repository. An accepted-here/rejected-there
split is worse than a narrow set applied consistently.

### Pattern: document every key in `templates/trellis/config.yaml`

Every accessor in `common/config.py` must have a corresponding commented-out
example in `packages/cli/src/templates/trellis/config.yaml`, with:

- A short prose explanation of effects (default behavior + opt-in/opt-out
  semantics).
- The accepted values, including the boolean alias set when relevant.
- The default value commented out (so the key is discoverable but the file
  doesn't override the in-code default until the user uncuts it).

```yaml
# Auto-commit behavior for session journal + task archive operations.
# - true (default): scripts auto-stage and auto-commit ...
# - false: scripts do not touch git. Files are still written to disk; ...
#
# Accepts: true / false / yes / no / 1 / 0 / on / off (case-insensitive).
#
# session_auto_commit: true
```

If the key is undocumented in `config.yaml`, users discover it only by
reading source — which guarantees they will instead invent a custom
workaround (see "AI-invented `git add -f`" above for what custom
workarounds look like in practice).

### Pattern: fixture tests must include the inline-comment form

Test fixtures for any config accessor MUST include at least one row of the
form `key: value  # comment`. This is the form that breaks custom readers
silently. Without this fixture, regressions in `_strip_inline_comment` go
undetected.

```python
# test fixture
config_yaml = """
session_auto_commit: false  # opt out — gitignored .trellis/
session_commit_message: "chore: record"  # custom message with quotes
"""
# Both must parse to the unquoted, comment-free value.
```

### Wrong vs Correct

#### Wrong — custom reader, no inline-comment handling

```python
def _read_session_auto_commit(repo_root: Path) -> bool:
    text = (repo_root / ".trellis/config.yaml").read_text(encoding="utf-8")
    for line in text.splitlines():
        if line.startswith("session_auto_commit:"):
            return line.split(":", 1)[1].strip() == "true"
    return True
# Fails on `session_auto_commit: false  # opt out` — returns True.
```

#### Correct — typed accessor on `_load_config`

```python
from common.config import get_session_auto_commit

if not get_session_auto_commit(repo_root):
    return  # respects inline comments, quotes, and bool aliases
```

### Tests Required

When adding a new accessor in `common/config.py`:

- Default behavior when the key is absent from `config.yaml`.
- Value with inline comment: `key: value  # comment`.
- Value with surrounding quotes: `key: "value"` and `key: 'value'`.
- For boolean accessors: each of `true / false / yes / no / 1 / 0 / on / off`
  in both upper and lower case.
- Invalid value → returns default, prints stderr warning, does not raise.

---

## Monorepo Config API (`common/config.py`)

### Config Functions

| Function | Return | Purpose |
|----------|--------|---------|
| `is_monorepo(repo_root)` | `bool` | Whether `packages:` exists in config.yaml |
| `get_packages(repo_root)` | `dict[str, dict] \| None` | All packages from config.yaml (`{name: {path, type?}}`) |
| `get_default_package(repo_root)` | `str \| None` | The `default_package` from config.yaml |
| `get_submodule_packages(repo_root)` | `dict[str, str]` | Packages with `type: submodule` (`{name: path}`) |
| `get_spec_base(package, repo_root)` | `str` | `"spec"` (single-repo) or `"spec/<package>"` (monorepo) |
| `validate_package(package, repo_root)` | `bool` | Whether package exists in config (always `True` for single-repo) |
| `resolve_package(task_pkg, repo_root)` | `str \| None` | Resolve package: task → default → None |
| `get_spec_scope(repo_root)` | `str \| list \| None` | The `session.spec_scope` config value |
| `get_hooks(event, repo_root)` | `list[str]` | Hook commands for lifecycle event |

### Config.yaml Schema

```yaml
# Auto-detected monorepo packages (written by trellis init)
packages:
  cli:
    path: packages/cli
  docs-site:
    path: docs-site
    type: submodule       # optional, marks git submodule
default_package: cli      # first non-submodule package

# Session behavior
session:
  spec_scope: active_task  # or ["cli", "docs-site"] or omit for full scan

# Update behavior
update:
  skip:
    - .claude/commands/trellis/my-custom.md

# Lifecycle hooks
hooks:
  after_create:
    - "python3 .trellis/scripts/hooks/my_hook.py create"
```

### Task → Package Binding Contract

**Rule**: The `package` field on a task is **bound at `task create` time and frozen into `task.json.package`**. Downstream scripts read that field; they do **not** re-resolve package from path, cwd, or runtime context.

**Why it matters**: Once a task exists, changing `default_package` in `config.yaml` will not retroactively rebind existing tasks. Path-based inference is not implemented anywhere in the script layer — callers (human or AI) must pass `--package` explicitly if they want non-default binding.

**Resolution order at `task create`** (`common/task_store.py:cmd_create`):

| Priority | Source | Behavior on invalid value |
|---|---|---|
| 1 | CLI `--package <pkg>` (explicit) | **Fail-fast**: print available packages, exit 1 |
| 2 | `default_package` (config.yaml) | Warn to stderr, fall through to `None` |
| 3 | `None` | Task stored with `package: null` (allowed; spec scope falls back to full scan) |

Single-repo mode (`packages:` absent from config): `--package` triggers a stderr warning and is silently ignored; stored `package` is always `None`.

**Resolution order at read-time** (any script reading an existing task):

| Priority | Source |
|---|---|
| 1 | `task.json.package` (the frozen binding) |
| 2 | `resolve_package(task_package=..., repo_root=...)` — falls back to `default_package` if `task.json.package` is missing/invalid |

Do **not** re-infer package from cwd, worktree path, or git remote. If the task is mis-bound, fix the stored field, do not wrap reads in path logic.

**Spec scope is a separate layer** (`common/packages_context.py:_resolve_scope_set`). It consumes `task.package` but also has its own config surface `session.spec_scope`:

| `session.spec_scope` value | Behavior |
|---|---|
| omitted / `null` | Full scan — all packages in `spec_scope` |
| `"active_task"` | Use current task's `package`; fall back to `default_package` if missing |
| `list[str]` | Use the explicit list; invalid entries fall back to task / default |

### Wrong vs Correct

#### Wrong — re-inferring package at read-time

```python
# DON'T: re-derive package from cwd
def get_task_package(task_dir: Path) -> str | None:
    cwd = Path.cwd()
    for name, cfg in get_packages(repo_root).items():
        if cwd.is_relative_to(repo_root / cfg["path"]):
            return name
    return get_default_package(repo_root)
```

Why wrong: silently diverges from `task.json.package`. A task created under `packages/cli` but later read from `docs-site/` would flip package, breaking spec scope, session runtime, and Linear sync idempotency.

#### Correct — read the frozen field, fall back through `resolve_package`

```python
task = load_task(task_dir)
task_package = task.package if task and isinstance(task.package, str) else None
package = resolve_package(task_package=task_package, repo_root=repo_root)
# package is now: task.json binding → default_package → None (in that order)
```

### Tests Required

When changing `cmd_create`, `resolve_package`, or `validate_package`:

- `test/commands/task_store.test.ts` (or equivalent Python test):
  - `--package <valid>` in monorepo → `task.json.package == <valid>`
  - `--package <invalid>` in monorepo → exit 1, stderr lists available packages, no `task.json` written
  - `--package <anything>` in single-repo → warning on stderr, `task.json.package is None`
  - no `--package` in monorepo with `default_package` set → `task.json.package == default_package`
  - no `--package` in monorepo with `default_package` missing from `packages:` → warning, `task.json.package is None`
- Assertion points: `task_json_path.exists()`, `read_json(task_json_path)["package"]`, captured stderr.

---
