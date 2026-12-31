# Release Process

Release, versioning, docs, and npm publishing rules for the Trellis monorepo.

## Packages & CI-Only Publishing

One git tag publishes two version-locked packages via `.github/workflows/publish.yml` (never run `npm publish` or `pnpm publish` locally; local machines run only `pnpm pack`, `release-preflight`, tests, lint, typecheck, and dry-runs):

| Package | Role |
|---|---|
| `@mindfoldhq/trellis` | User-facing CLI |
| `@mindfoldhq/trellis-core` | Programmatic core APIs |

Both must exist at the exact same version and npm dist-tag. On partial/inconsistent publish:
1. Inspect the GitHub Actions run.
2. Check registry state: `npm view @mindfoldhq/trellis@<version> version dist-tags --json --registry=https://registry.npmjs.org/` (and `@mindfoldhq/trellis-core@<version>`).
3. Fix the workflow/scripts and re-run CI (or move the tag if unchanged). Never publish a missing package locally (loses CI provenance and hides workflow bugs).
4. Post-publish check: `node packages/cli/scripts/release-preflight.js verify-npm --package all`.

## Version Invariants

| Invariant | Rule |
|---|---|
| Shared version | `packages/cli/package.json` and `packages/core/package.json` match |
| Shared tag | Git tag `v<version>` matches both |
| Shared dist-tag | `alpha` (`-alpha.N`), `beta` (`-beta.N`), `rc` (`-rc.N`), `latest` (GA) |
| Source / packed dep | Source uses `workspace:*`; packed CLI pins exact `@mindfoldhq/trellis-core` release version |

Source of truth: `packages/cli/scripts/release-preflight.js` (`check-versions`, `verify-packed-cli`, `publish-plan`).

## Branch Tracks & Docs-Site Lifecycle

| Track | Branch | Version | npm tag |
|---|---|---|---|
| Stable | `main` | `X.Y.Z` | `latest` |
| Beta | `feat/vX.Y.Z-beta` (or long-lived beta branch) | `X.Y.Z-beta.N` | `beta` |
| RC | RC or stabilized beta branch | `X.Y.Z-rc.N` | `rc` |
| GA promotion | stable branch / `main` | `X.Y.Z` | `latest` |
| Personal | `feat/personal-*` | `X.Y.Z-personal.N` | *(local/fork only — tag `personal/<version>`, never `v*`)* |

**Tagging invariant**: always create an annotated git tag immediately after every version-bump commit (`git tag -a personal/<version> -m "<summary>"` on personal tracks so `.github/workflows/publish.yml` is not triggered; `v<version>` on release tracks).

New beta cycles start from the current stable baseline with the next minor/major version (never continue an older beta line after RC/GA). Stable fixes cherry-pick `main` → beta/rc; beta-only features do not cherry-pick back to `main`.

Docs-site root holds stable docs; prereleases live under `beta/` and `rc/`. Run transition scripts only on track changes (not per-patch releases):
- Start beta: `docs-site/scripts/docs-beta-start.sh`
- Beta → RC: `docs-site/scripts/docs-beta-to-rc.sh`
- RC → GA: `docs-site/scripts/docs-promote.sh`

Per-patch releases add EN/ZH changelog MDX files, update `docs-site/docs.json`, commit/push `docs-site` first, then bump the main-repo pointer. See `.trellis/spec/docs-site/docs/release-lifecycle.md`.

## Submodule Ordering & Pre-Release Sweep Contracts

### Every modified submodule must be pushed before tagging

`publish.yml` runs `git submodule update --init --recursive` against the tagged commit. Any submodule pointer missing from its remote fails CI checkout (`upload-pack: not our ref <SHA>`), even though main-repo `git status` looks clean.

Always commit and push submodules (`docs-site`, `marketplace`) first, then commit the pointer in the main repo. Verify reachability before `pnpm release`:

```bash
git submodule foreach 'git fetch origin -q; sha=$(git rev-parse HEAD); \
  git merge-base --is-ancestor $sha origin/main \
    && echo "ok $name" || echo "FAIL $name $sha not on remote"'
```

- **Do NOT use `git ls-remote origin $sha`**: `ls-remote` matches ref names, not ancestor commits, so it false-fails on healthy non-tip pointers.
- Recovery if already tagged: `cd <submodule> && git checkout -B main && git push origin main`, then `gh run rerun <id> --failed` (no new tag needed).

### Pre-release `git add` MUST exclude `.trellis/`

`packages/cli/scripts/release.js` must exclude `docs-site`, `marketplace`, and `.trellis` from its automatic pre-release sweep:

```js
run("git add -A -- ':!docs-site' ':!marketplace' ':!.trellis'");
```

`.trellis/tasks/` is not gitignored; a blanket `git add -A` sweeps in dirty in-progress task dirs, journals, and runtime artifacts. Staging `.trellis/` is permitted only via `common/safe_commit.py`'s allowlist (see `script-conventions.md`).

## Manifest Continuity Across Branches

Every published version between `fromVersion` and `toVersion` needs `packages/cli/src/migrations/manifests/<version>.json` on the release branch. Restore missing stable patch manifests deliberately with `git show main:packages/cli/src/migrations/manifests/<version>.json > ...` — never auto-merge whole manifest directories across branches (branch-specific manifests may reference files absent on the other branch).

## Command & Publish Workflow Sequences

Root scripts (`pnpm release`, `pnpm release:beta`, `pnpm release:rc`, `pnpm release:promote`) invoke `packages/cli/scripts/release.js`:
1. `check-manifest-continuity`
2. `check-docs-changelog --type beta|rc|promote` (prerelease/promotion)
3. Core tests, then CLI tests
4. Pre-release commit (excluding `docs-site`, `marketplace`, `.trellis`)
5. `bump-versions.js <type>` + `release-preflight check-versions`
6. Version commit (message = version string), tag `v<version>`, push branch and tags

`.github/workflows/publish.yml` (idempotent on tag reruns):
1. Install dependencies
2. `release-preflight check-versions --require-tag`
3. `pnpm typecheck`, `pnpm test`, `pnpm build`
4. `release-preflight verify-packed-cli`
5. `release-preflight publish-plan --github`
6. Publish `@mindfoldhq/trellis-core` if missing, then `@mindfoldhq/trellis` if missing (core first)
7. `release-preflight verify-npm --package all`

## Artifact Verification for Release-Claimed Assets

Anything described as "bundled", "installed automatically", or "included with Trellis" must be verified in the built artifact, not only the source tree:
1. Run `pnpm --filter @mindfoldhq/trellis build`.
2. Run `npm pack --dry-run --json` from `packages/cli/` and confirm expected `dist/templates/**` entries exist.
3. In a fresh temp git repo, run `node /path/to/Trellis/packages/cli/bin/trellis.js init -u smoke --yes --claude --codex` (or relevant flags).
4. Assert generated files and `.trellis/.template-hashes.json` contain expected paths.
5. Run `node .../bin/trellis.js update --dry-run` and confirm up to date.

## Pre-Release Checklist

- [ ] Clean worktree except intentional release changes; relevant specs read.
- [ ] Manifest exists for target version; breaking releases include `migrationGuide` and `aiInstructions`.
- [ ] EN/ZH docs-site changelogs match 1:1 and are registered in `docs-site/docs.json`.
- [ ] All submodules verified as ancestors of remote `origin/main` before tagging.
- [ ] `release-preflight check-versions` and `verify-packed-cli` pass.
- [ ] Release-claimed bundled assets verified via `npm pack --dry-run --json` and fresh temp-repo smoke test.
- [ ] `pnpm lint && pnpm typecheck && pnpm test` pass (or blocker recorded); publishing left to CI.

Cross-refs: `trellis-core-sdk.md`, `migrations.md`, `.trellis/spec/docs-site/docs/release-lifecycle.md`, `quality-guidelines.md`.
