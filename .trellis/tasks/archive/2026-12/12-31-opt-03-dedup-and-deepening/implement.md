# Campaign 3 Implementation Plan

> Authoritative Task Contract lives in [prd.md](./prd.md). Architecture and seam design live in [design.md](./design.md).

## Execution Checklist

- [ ] Step 1: Finalize `prd.md`, `design.md`, `implement.md`, `implement.jsonl`, `check.jsonl`; validate and `task.py start`.
- [ ] Step 2A: Create `packages/cli/src/templates/shared-hooks/_hook_runtime.py` and immediately mirror to `.agents/hooks/` and `.claude/hooks/` before editing any hook entrypoint.
- [ ] Step 2B: Refactor all 5 shared hook scripts (`guard-workflow-write.py`, `inject-shell-session-context.py`, `inject-subagent-context.py`, `inject-workflow-state.py`, `session-start.py`) to delegate shared helpers to `_rt`, sync `.agents/hooks/` and `.claude/hooks/`.
- [ ] Step 2C: Update `packages/cli/src/templates/shared-hooks/index.ts` (`SHARED_HOOK_RUNTIME_FILE`, `getSharedHookRuntimeScript`, `getSharedHookScriptsForPlatform`), update single-hook test copy fixtures, and add the permanent AST zero-duplicate test in `packages/cli/test/templates/shared-hooks.test.ts`.
- [ ] Step 3: Decompose `packages/cli/src/commands/update.ts` into `packages/cli/src/commands/update/{types,config-and-managed,snapshot-backup,template-collector,migrations-runner,apply-and-reporting}.ts`, keeping `update.ts` as thin orchestrator and re-export seam; update `packages/cli/test/regression.test.ts` L10600 path if needed.
- [ ] Step 4: Decompose `trellis-hud/Sources/TrellisHUDApp/App/HUDStore.swift` into `Sources/TrellisHUDApp/App/Stores/{HUDDataProvider,HUDHistoryStore,HUDUpgradeStore,HUDRuntimeStore,HUDWorkspaceStore}.swift`, preserving `HUDStore.handleWorkspaceChange(_:)` and all SwiftUI bindings.
- [ ] Step 5: Run full verification suites in both repos, execute `code-review-expert` Headless Mode audit, and fix any Critical/High/Medium findings.
- [ ] Step 6: Update backend specs (`commands-update.md` and `hooks-and-extensions.md` or `cross-platform-and-hooks.md`), commit cleanly in both repos, finish & archive task, and record Session 3 in journal.

## Verification Commands

### Trellis
```bash
diff -rq .trellis/scripts packages/cli/src/templates/trellis/scripts -x __pycache__
diff -rq .agents/hooks packages/cli/src/templates/shared-hooks -x __pycache__ -x index.ts
python3 -c '
import pathlib
src = pathlib.Path("packages/cli/src/templates/shared-hooks")
claude = pathlib.Path(".claude/hooks")
for name in ["_hook_runtime.py", "guard-workflow-write.py", "inject-subagent-context.py", "inject-workflow-state.py", "session-start.py"]:
    assert (claude / name).read_bytes() == (src / name).read_bytes(), f"Mismatch: {name}"
print("claude hooks parity OK")
'
python3 -c '
import ast, pathlib, collections
hooks_dir = pathlib.Path("packages/cli/src/templates/shared-hooks")
fn_files = collections.defaultdict(list)
for f in sorted(hooks_dir.glob("*.py")):
    tree = ast.parse(f.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name != "main":
            fn_files[node.name].append(f.name)
dups = {k: v for k, v in fn_files.items() if len(v) > 1}
assert not dups, f"Duplicated functions remain: {dups}"
print("Zero cross-file duplicated helpers OK")
'
pnpm build && pnpm lint && pnpm typecheck && pnpm --filter @mindfoldhq/trellis lint:py && pnpm test
uv run --with pytest --with hypothesis pytest -v packages/cli/test/property/python
python3 ./.trellis/scripts/task.py spec-check
node packages/cli/bin/trellis.js --version
```

### trellis-hud
```bash
cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/build-and-test.sh
cd /Users/superjinge/Documents/doc/Github/trellis-hud && ./scripts/bundle-app.sh
codesign --verify --deep --strict /Users/superjinge/Documents/doc/Github/trellis-hud/build/TrellisHUD.app
```

## Rollback Points

- **Trellis**: `git revert` the Campaign 3 commit.
- **`trellis-hud`**: `git revert` the Campaign 3 commit.
