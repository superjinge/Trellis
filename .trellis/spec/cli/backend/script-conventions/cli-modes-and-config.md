# Script Conventions — CLI Modes, Output Parsing & Config Helpers

## CLI Mode Extension (`--mode`)

Use `--mode` when a script serves different presentations over shared data (e.g. `get_context.py --mode default|record`), rather than creating duplicate scripts.

### Session Context Git Contract (`common/session_context.py`)

Signatures: `_collect_root_git_info(repo_root: Path) -> dict`, `_collect_package_git_info(repo_root: Path, discover_unconfigured: bool = False) -> list[dict]`.

Before rendering root Git status (default/record, text/JSON), probe with `git rev-parse --is-inside-work-tree`:
- **Git root**: render branch, working-directory state, and recent commits. JSON sets `isRepo: true`, `branch`, `isClean`, `uncommittedChanges`, `recentCommits`.
- **Non-Git root**: skip root status/log commands. NEVER emit synthetic values (`Branch: unknown`, `Working directory: Clean`, `(no commits)`). Render explicit non-Git-root notes in both `## GIT STATUS` and `## RECENT COMMITS`, and JSON sets `isRepo: false`, `branch: ""`, `isClean: false`.
- **Package repos**: append after root. Configured `packages.<name>.git: true` entries with `.git` are authoritative (missing `.git` skipped). Only when root is non-Git and configured package repos are empty, run the bounded child-repo scan (fewer than two discovered → do not infer polyrepo layout).

Tests: non-Git root with configured `git: true` package (default + record text), unconfigured multi-repo fallback, JSON `isRepo: false` / `isClean: false`.

## Parsing Structured Command Output

NEVER blindly `.strip()` positional output before parsing — leading whitespace often encodes status:
- `git submodule status`: `' '` initialized, `'-'` uninitialized, `'+'` modified.
- `git status --porcelain`: two-char `XY` prefix.
- `git diff --name-status`, `docker ps --format`: positional/tab-separated columns.

Strip only trailing `\n` (`rstrip("\n")`), parse the prefix/columns, then `.strip()` extracted fields.

## Config Helpers (`common/config.py` & `common/trellis_config.py`)

All `.trellis/config.yaml` reads MUST flow through one parser chain:

```text
_load_config(repo_root)                # common/config.py
read_trellis_config(repo_root)         # common/trellis_config.py
  -> parse_simple_yaml(content, source)  # ONLY copy, in trellis_config.py
    -> _strip_inline_comment(value)
    -> _unquote(value)
```

`trellis_config.py` has zero package imports so hooks can copy it standalone; `config.py` imports `parse_simple_yaml` from it. Never add a second YAML parser copy (enforced by `regression.test.ts`).

### Supported YAML Subset & Fail-Open Behavior

- All parsed values are strings (`"false"`, `"2000"`); typed accessors coerce.
- Supported: `key: value`, nested indentation mappings, `- ` scalar lists, whole-line and inline `#` comments, one layer of matching quotes.
- Outside-subset unquoted constructs emit a stderr warning with file + line and are **skipped** (never silently mis-parsed): mapping inside a list (previously hoisted to root), block scalars (`|`), anchors/aliases/merge keys/flow collections (`&b`, `*b`, `[a, b]`). Quoted values like `cmd: "a | b"` stay intact.
- `_load_config` is fail-open in both modules: unreadable file returns `{}` silently; parse exceptions (e.g. `RecursionError`) warn once and return `{}`. Malformed config must never break `task.py create`.

### Typed Accessors & Boolean Tolerance

- Never write ad-hoc YAML readers (inline comments like `key: value  # note` silently break custom splitters).
- Each key gets `DEFAULT_<KEY>` + `get_<key>(repo_root=None)` handling coercion and fallback-with-stderr-warn (never raising).
- **All booleans go through `coerce_config_bool(value, default, label)`**: accepts native YAML bools and case-insensitive `true / false / yes / no / 1 / 0 / on / off`; invalid values warn and return `default`. Never use a narrower per-key check (e.g. `== "true"` causes split semantics with `yes`).
- `codex.dispatch_mode`: read via `get_codex_dispatch_mode()`. Missing defaults to `auto`; invalid explicit value warns and falls back to `inline`.
- Document every accessor in `packages/cli/src/templates/trellis/config.yaml` (commented-out default, effect, accepted values/bool aliases).
- Accessor tests MUST cover: missing key default, `key: value  # comment`, single/double quotes, all bool aliases in upper/lower case, invalid value warning + default fallback.

## Monorepo Config API (`common/config.py`)

| Function | Return | Purpose |
| --- | --- | --- |
| `is_monorepo(repo_root)` | `bool` | Whether `packages:` exists |
| `get_packages(repo_root)` | `dict[str, dict] \| None` | `{name: {path, type?, git?}}` |
| `get_default_package(repo_root)` | `str \| None` | `default_package` value |
| `get_submodule_packages(repo_root)` | `dict[str, str]` | `{name: path}` for `type: submodule` |
| `get_spec_base(package, repo_root)` | `str` | `"spec"` (single-repo) or `"spec/<package>"` |
| `validate_package(package, repo_root)` | `bool` | Exists in config (always `True` single-repo) |
| `resolve_package(task_pkg, repo_root)` | `str \| None` | `task` → `default_package` → `None` |
| `get_spec_scope(repo_root)` | `str \| list \| None` | `session.spec_scope` |
| `get_hooks(event, repo_root)` | `list[str]` | Lifecycle hook commands |

### Task → Package Binding Contract

`task.json.package` is **bound at `task create` time and frozen**. Downstream readers never re-infer package from `cwd`, worktree path, or git remote.

- At `cmd_create`:
  1. Explicit `--package <pkg>`: invalid in monorepo → fail fast (list valid packages, exit 1). In single-repo → warn on stderr, ignore, store `null`.
  2. `default_package`: invalid → warn on stderr, fall through to `None`.
  3. Otherwise `package: null` (full spec scan).
- At read time: use `resolve_package(task_package=task.package, repo_root=repo_root)` (`task.json.package` → `default_package` → `None`).
- `session.spec_scope` (`common/packages_context.py:_resolve_scope_set`): omitted/`null` = full scan; `"active_task"` = task's package (fallback `default_package`); `list[str]` = explicit list (invalid entries fall back to task/default).

Tests (`cmd_create` / `resolve_package` / `validate_package`): valid `--package`, invalid `--package` (exit 1, no `task.json`), single-repo `--package` (warn + `None`), missing `--package` with valid vs dangling `default_package`.
