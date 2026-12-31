# `trellis ablate` and `trellis restore`

Sources: `packages/cli/src/commands/ablate.ts`, `packages/cli/src/utils/ablation-store.ts`, `packages/cli/src/utils/managed-removal.ts`.

Temporarily subtracts all supported project-owned Trellis activation surfaces and later restores the exact pre-ablation state. Scope is full-only (no capability selection or release baselines).

## Command Contract

```text
trellis ablate [--dry-run] [-y|--yes]
trellis restore [--dry-run] [-y|--yes]
```

- `--dry-run`: plan and conflict-check with zero project or state mutation.
- `--yes`: skip confirmation; non-TTY mutation without `--yes` fails closed.
- Repeated `ablate` never stacks transactions (directs user to `restore`).
- Mutation acquires one atomic per-project operation reservation shared with `restore` (held through staging, apply/rollback, and final state transition; released on every success/failure path).
- Exit 0 no-ops: missing install (`Trellis is not installed in this project.`); missing state or repeated successful restore (`No Trellis ablation transaction exists for this project.`).
- Successful ablate/restore instructs the user to start a fresh agent session.

Distinct from `trellis uninstall` (permanent, best-effort, no recovery), `TRELLIS_HOOKS=0` (hooks only), `no-trellis` (prompt convention), and benchmark runners (no worktrees/agents/scoring/git hiding).

## Ownership Boundary

Authoritative source: v2 `.trellis/.template-hashes.json`. Before planning, calls `getConfiguredPlatforms()` unchanged and prunes orphan manifest keys in memory. Shares `utils/managed-removal.ts` structured-file scrubbers with `uninstall`.

Full ablation subtracts: (1) manifest-owned platform files, (2) Trellis fields/blocks in registered mixed files, (3) visible `.trellis/` (incl. tasks/specs/workspace), (4) managed dirs proven empty after deletions. Non-manifest files and non-Trellis mixed-file content stay untouched. A malformed mixed file that cannot be proven scrubbed fails before backup or mutation.

## External Transaction & Recovery State Validation

Default path: `~/.trellis/ablations/v1/<sha256-canonical-project-root>/{state.json,backup/}` (`TRELLIS_ABLATION_STATE_ROOT` override allowed only outside the project). Outer dir uses `0700`; backups preserve original modes for restoration.

Strict v1 state fields: `status` (`preparing | applied | restoring | conflict`), canonical project root + full SHA-256 identity, CLI version, capability ID `trellis.full`, configured platforms, pruned manifest, and per-path relative path / pre-fingerprint / expected ablated fingerprint / `backupPath`. Fingerprints distinguish absent, file, directory, and symlink (hashes, sizes, link targets, relevant modes). `ALLOWED_ABLATION_TRANSITIONS` is enforced inside `transitionAblationState`: `preparing -> applied|restoring|conflict`, `applied -> restoring|conflict`, `restoring -> conflict`, `conflict -> restoring|conflict` (resumable `restoreAblationTransaction` skips re-entering `restoring` when already `restoring`).

Validation contract (`stageAblationTransaction`, `loadAblationTransaction`, `parseAblationState`):
- Validate `TRELLIS_ABLATION_STATE_ROOT` — **including its nearest existing symlink ancestor** — resolves outside the canonical project on **both** stage and load, before creating/reading any recovery object.
- In-memory `preparing` state must pass the same strict Zod schema and path validation as reloaded `state.json` before creating any transaction dir.
- Non-absent entry's `backupPath` must equal `backup/<entry.relativePath>` exactly; absent entries must have no `backupPath`.
- Publish state atomically only after every backup fingerprint verifies.

| Condition | Result |
|---|---|
| State root or symlink ancestor resolves inside project | Refuse before any mutation |
| Unknown/extra/malformed state field | Strict parse error; no publication |
| Mismatched, missing, or unexpected `backupPath` | Parse/stage refusal |
| Valid external state | Verify every backup, then allow restore preflight |

## Path & Symlink Safety

Before joining any manifest/state path: POSIX relative only; reject absolute, empty, `.`, `..`, NUL, or backslash segments; lexical containment under canonical project root; `lstat` leaf semantics; parent symlinks must resolve inside project; leaf symlinks are opaque (never dereferenced); unsupported object types and manifest-owned directories fail closed. `.trellis` itself may be a symlink (preserves link, not target).

## Ablate & Restore Transactions

**Ablate:**
1. Validate cwd/install/v2 manifest; reject existing transaction.
2. Build strict removal plan and predict empty managed dirs.
3. Render plan; `--dry-run` exits here.
4. Acquire per-project reservation; recheck no transaction appeared.
5. Copy affected paths to temp external transaction and verify all backup fingerprints.
6. Atomically write strict `preparing` state and rename transaction into place before first project mutation.
7. Atomically rewrite mixed files, unlink opaque leaves, remove `.trellis`, prune empty managed dirs.
8. Verify all expected ablated fingerprints, then atomically mark `applied`.
9. On apply/verify failure, attempt exact rollback under the same reservation; delete recovery state only after verified rollback, else retain `preparing`/`restoring` so retries accept either exact endpoint.
10. Release reservation on every exit. Never touches Git.

**Restore:**
1. Strictly load state for canonical current project.
2. Compare **all** affected paths before the first write.
3. Any mismatch reports `conflict` with zero restored paths (keep `preparing`/`restoring` if it supplies endpoint relaxation; else persist `conflict`).
4. `preparing`/`restoring`/`conflict` accepts paths matching either exact pre-state or expected ablated state (crash and manual-revert recovery without accepting arbitrary edits).
5. Mark `restoring`. For regular files: stage bytes+mode in same-dir temp file, re-fingerprint target immediately before rename, atomic rename (target change → conflict).
6. Deleted regular files restore via exclusive hard link; deleted symlinks via exclusive creation; directories prepared beside destination and renamed into place. Restore modes and verify all pre-fingerprints; on failure clean temp files and retain `restoring`.
7. Delete external transaction only after complete verification.

Note: the reservation serializes Trellis operations, not external editors (no portable atomic CAS on existing mixed files). No three-way merge: resolve conflicts by restoring the reported path to its expected ablated state and rerunning `trellis restore`.

## Privacy, Session Boundary & Required Tests

Exact `.trellis/` task/spec/workspace bytes are backed up temporarily for recovery (disclosed before mutation, private state root, deleted on verified restore); browser/host transcripts and global channel logs are never collected. Meaningful ablation comparison requires a fresh agent session.

Required tests: v1 schema/identity/permission/corruption rejection; file/dir/symlink fingerprints + non-dereferencing backup; inside-project & symlink-ancestor state root refusal without dir creation; mismatched/missing/unexpected `backupPath` rejection; invalid manifest paths & external parent-symlink refusal; `init → ablate → restore` round trip with user neighbors; dry-run/cancel/non-TTY/no-install/no-state/repeated commands; interrupted `preparing` recovery & rollback; all-path conflict with zero writes; existing uninstall scrubber/integration/dirty/over-delete suites.
