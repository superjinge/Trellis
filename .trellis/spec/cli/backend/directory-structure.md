# Directory Structure

TypeScript ESM monorepo publishing `@mindfoldhq/trellis` (CLI) and `@mindfoldhq/trellis-core` (reusable APIs). Trellis dogfoods its own `.cursor/`, `.claude/`, and `.trellis/` assets as templates for new projects.

## Package & Layer Layout

| Layer / Package | Path | Responsibility |
|---|---|---|
| Core | `packages/core/src/` | Reusable APIs (`channel/`, `task/`, `testing/`, `index.ts`); explicit exports in `packages/core/package.json` |
| CLI entry | `packages/cli/src/cli/index.ts` | Commander.js parsing, help, command dispatch |
| Commands | `packages/cli/src/commands/` | Command orchestration (`init.ts`, `update.ts`, `uninstall.ts`, `mem.ts`, `channel/`, etc.) |
| Configurators | `packages/cli/src/configurators/` | Platform template collection and generation |
| Templates | `packages/cli/src/templates/` | Non-dogfooded platform/common/spec templates (`*.md.txt`, `*.yaml.txt`) |
| Types / Utils / Constants | `packages/cli/src/{types,utils,constants}/` | CLI-local types, helpers, path/name constants |
| Build/release scripts | `packages/cli/scripts/` | Release, manifest, template copy, verification scripts |

Shared non-terminal logic belongs in `packages/core/src/`; see `trellis-core-sdk.md`.

## Dogfooding Architecture

| Source | Copied to | Dogfooded? | Notes |
|---|---|---|---|
| `.cursor/`, `.claude/` | same | Yes | Copied into `dist/` by `packages/cli/scripts/copy-templates.js` |
| `.trellis/scripts/` | `.trellis/scripts/` | Yes | Excludes `multi_agent/`; `scripts/hooks/` is project-specific |
| `.trellis/workflow.md`, `.trellis/.gitignore`, `.trellis/workspace/index.md` | same | Yes | Only `workspace/index.md`, never developer subdirs |
| `packages/cli/src/templates/markdown/spec/**/*.md.txt` | `.trellis/spec/**/*.md` | No | Generic user-filled spec stubs |
| `packages/cli/src/templates/markdown/agents.md` | `AGENTS.md` | No | Project root file |

Parity between dogfood `.trellis/scripts/`, shared hooks, `workflow.md`, and Pi extension vs CLI templates is enforced by `packages/cli/test/contracts/spec-invariants.test.ts`.

`packages/cli/src/templates/extract.ts` exposes `getTrellisSourcePath()`, `readTrellisFile(relativePath)`, and `copyTrellisDir(srcRelativePath, destPath, { executable? })` for dev and production builds.

## Configurator Pattern

Each configurator exports `collect<Platform>Templates(): Map<string, string>` and registers `fromTemplates(collect<Platform>Templates)` in `configurators/index.ts`. Full map contract, exceptions requiring custom `configure`, and parity oracle live in `configurator-shared.md`.

## Naming & Template Extension Invariant

- TS files and directories: `kebab-case`. Templates: `*.md.txt` / `*.yaml.txt` (prevents IDE preview and marks files as templates).
- **Invariant:** `packages/cli/src/templates/markdown/spec/` must contain **only `.md.txt` files**. Bare `.md` files ship in `dist/` unused because `markdown/index.ts` ignores them. Write repo dogfood specs to `.trellis/spec/<pkg>/<layer>/*.md`, not `templates/markdown/spec/`.
- Audit command: `find packages/cli/src/templates/markdown/spec -type f -name "*.md" ! -name "*.md.txt"` (must be empty).

## Monorepo Detection (`project-detector.ts`)

`detectMonorepo(cwd)` returns `null` (no workspace/submodule/polyrepo detected), `[]` (workspace config exists but no packages match), or `DetectedPackage[]`.

Priority (checked in order, results merged and deduplicated by normalized path):
1. `.gitmodules` (builds submodule lookup set; submodule-only repos still return non-null)
2. `pnpm-workspace.yaml` (`packages:`)
3. `package.json` `workspaces` (array or `{packages: [...]}`)
4. `Cargo.toml` `[workspace]` (`members` minus `exclude`)
5. `go.work` (`use` block or single-line)
6. `pyproject.toml` `[tool.uv.workspace]` (`members`)
7. `parsePolyrepo` — sibling `.git` scan, **only if 1–6 all miss AND submodule set is empty**

`DetectedPackage` fields: `name`, `path` (normalized, no `./` or trailing `/`), `type` (`ProjectType`), `isSubmodule`, `isGitRepo`. **`isSubmodule` and `isGitRepo` are mutually exclusive.**

- **`expandWorkspaceGlobs()`:** supports `*` only as a full path segment (no `**`, `?`, or `[abc]`), excludes dotfiles, supports `!` exclusions.
- **`readPackageName()` fallback chain:** `package.json` `name` → `Cargo.toml` `[package].name` → `go.mod` `module` last segment → `pyproject.toml` `[project].name` → `path.basename(pkgPath)`.
- **`parsePolyrepo()` rules:** scans max 2 levels deep; stops descending once `.git` is found (atomic repo); ignores dotfiles and `node_modules`, `target`, `dist`, `build`, `out`, `bin`, `obj`, `vendor`, `coverage`, `tmp`, `__pycache__` at every depth; checks `.git` via `fs.existsSync` without `.isDirectory()` (supports worktree gitlink files); skips submodules; returns `null` if `< 2` candidates. Do **not** add an extra flag guard — the interactive `confirm` prompt in `init.ts` is the user-intent gate.

## Monorepo Init Flow (`init.ts`)

- Flags: `--monorepo` (force; on miss prints all 7 markers + manual `config.yaml` example and `return`s rather than `process.exit(1)`), `--no-monorepo` (skip), neither (auto-detect + confirm).
- **Intentional omission:** no `--packages` flag. Non-standard layouts hand-edit `packages:` in `.trellis/config.yaml` (`writeMonorepoConfig` is non-destructive).
- Sequence: `detectMonorepo(cwd)` → interactive confirm → per-package blank vs remote template (skipped with `-y`) → `createWorkflowStructure()` (`spec/<name>/backend` for `backend`, `frontend` for `frontend`, both for `fullstack`/`unknown`; skips packages in `remoteSpecPackages`) → `writeMonorepoConfig()`.
- `writeMonorepoConfig()`: no-op if `config.yaml` missing or already contains `packages:`; appends `packages:` with `path` plus mutually exclusive `type: submodule` or `git: true`; sets `default_package:` to first non-submodule package (fallback: first).

### CLI ↔ Runtime Schema Parity

| `DetectedPackage` (TS) | `config.yaml` `packages.<name>` | Python reader (`.trellis/scripts/common/config.py`) |
|---|---|---|
| `isSubmodule: true` | `type: submodule` | `get_submodule_packages()` |
| `isGitRepo: true` | `git: true` | `get_git_packages()` |

`_is_true_config_value()` accepts case-insensitive `"true"`; YAML literals emit unquoted. Round-trip tested in `test/commands/init.integration.test.ts`.

`common/session_context.py` consumes `git: true` as primary truth; only when the Trellis root is not a git worktree and no package git repos are configured, it runs a read-only bounded fallback mirroring `parsePolyrepo()` (depth 2, same ignores, `.git` dir/file, stop on hit, `>= 2` repos). Never rewrites `config.yaml`.

## Workspace Journal Merge Behavior

- `.trellis/workspace/*/journal-*.md merge=union` lives in both `.gitattributes` (dogfood) and `packages/cli/src/templates/trellis/gitattributes.txt`. Parallel session blocks append and auto-resolve without conflicts.
- `index.md` intentionally has **no** merge attribute: it is rewritten wholesale each session (union merge would corrupt marker blocks). Normal 3-way conflicts are expected and safe to resolve by picking either side — `index.md` is a derived summary, not source of truth (`task.json` is).
- `ensureGitattributes()` (`packages/cli/src/configurators/workflow.ts`) adds the rule additively during `init` and `update` (never overwrites existing `.gitattributes`; no-op if already present).
- `add_session.py` prints a one-time non-blocking stderr warning when inside a git worktree with `session_auto_commit` enabled.

## Design Decisions

- **Remote templates (`giget`):** TS-native API with `gh:user/repo/path/to/subdir` support. `downloadWithStrategy()` deliberately omits `preferOffline` (network-first at all call sites).
- **Conflict strategies:** `skip` (default), `overwrite`, `append` (downloads to temp dir, runs `copyMissing`, deletes temp dir).
- **Extensible `INSTALL_PATHS`:** `spec` → `.trellis/spec`, `skill` → `.claude/skills`, `command` → `.claude/commands`, `full` → `.`. Adding a type requires only an `INSTALL_PATHS` entry + `index.json` entries.

## DO / DON'T

- **DO:** dogfood project assets; describe each platform once in `collect<Platform>Templates()`; use `.md.txt`/`.yaml.txt` for generic templates; document script invocations with `python3`.
- **DON'T:** hardcode file lists instead of directory/map collection; duplicate templates and dogfood sources; put project-specific content in generic templates; dogfood `spec/`.
