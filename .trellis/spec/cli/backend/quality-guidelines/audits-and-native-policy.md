# Quality Guidelines — Deprecation Audits, Routing Audits & Native Policy

## Schema Deprecation: Audit ALL Writers, Not Just the Creator

When removing a field from any persisted schema (`task.json`, migration manifests, config), removing it only from creator + reader leaves ghost writers (hooks, sub-processes, secondary languages, type declarations) re-populating it.

### Audit Contract

Search across ALL languages and manifests before landing:

```bash
grep -rn "<field_name>" --include="*.py" --include="*.ts" --include="*.js" --include="*.json" .
```

| Kind | Action |
|------|--------|
| **Schema / creator** (`task_store.cmd_create`, `@mindfoldhq/trellis-core/task:emptyTaskRecord` re-exported by `utils/task-json.ts:emptyTaskJson`) | Drop field from output |
| **Writer / updater** (hooks, plugins, secondary TS/Python builders) | Delete the write call or the function |
| **Reader / getter** (`tasks.py:load_task`) | Keep tolerant default (`data.get("field", default)`) for legacy files |
| **Type declarations** (`TaskData` TypedDict, TS interfaces) | Prune in the same PR — declarations act as reader-side contract writers |
| **Shipped-but-unused templates** (listed in `templates/*/index.ts`) | Treat as writers of expectations — delete or update |
| **Docs / comments** | Update references |
| **Tests** | Flip to "must NOT contain field" |

### Validation & Tests

- Fresh record: deprecated field absent (present = regression).
- Downstream event (e.g., hook firing after spawn): re-read file, assert field stays absent.
- Legacy record containing field: reader loads without raising.

**Canonical TS task shape**: `@mindfoldhq/trellis-core/task` (`TrellisTaskRecord` + `emptyTaskRecord(overrides)`); `packages/cli/src/utils/task-json.ts` only re-exports as `TaskJson` / `emptyTaskJson`. Both `init.ts` and `update.ts` must route through this factory — future task-schema audits cover `cmd_create`, `TrellisTaskRecord`/`emptyTaskRecord`, `utils/task-json.ts` callers, and Python `TaskData`.

---

## Routing Fixes: Audit ALL Entry Paths

Before fixing dispatch logic inside a command with early-return guards (e.g., `if (!isFirstInit && !options.force && !options.skipExisting) { await handleReinit(...); return; }`), inventory EVERY entry path into that outcome:

```bash
rg -n "<targetFn>" packages/cli/src/commands/<cmd>.ts
rg -n "if \(!options\.force.*return|return true" packages/cli/src/commands/<cmd>.ts
```

For each path record: reaches fix? flags required to enter? flags that bypass it?

- **Prefer funneling**: relax the early-return guard so all paths converge on one patched dispatch rather than patching each branch separately.
- **Test every entry path** using the exact reported flag combination — never rely on a bypass flag like `force: true` (that only tests the bypass route).
- Re-build `dist` and reproduce the user's literal command before claiming fixed. (Past bug: issue #204 patched main dispatch + tested with `force: true`, leaving `trellis init -u alice --codex --yes` broken inside `handleReinit`.)

---

## Native Dependency Policy

`better-sqlite3` (added in 0.6.0-beta.3) broke installation of the entire CLI on Windows + restricted networks (prebuild CDN timeout → `node-gyp` fallback requiring VS Build Tools) and was reverted in 0.6.0-beta.4. **A native dep install failure kills the whole CLI, not just one feature.**

### Rules

1. **Avoid native deps by default.**
2. **Justification bar**: require BOTH dramatic, unreplaceable perf (orders of magnitude, measured — not 2–3x) AND system CLI shell-out unviable.
3. **Alternative ladder (in preference order)**:
   1. Pure JS (zero install risk; I/O-bound CLIs rarely need native)
   2. Bundled WASM (e.g., `sql.js`; ~1–2 MB bundle, ~1.5–3x slower, no install fetch)
   3. Shell out to system CLI (`sqlite3`, `ffmpeg`, etc.; zero deps, handle PATH absence)
   4. Node built-in (`node:sqlite` once graduated from experimental in LTS)
   5. `optionalDependencies` + dynamic `await import(...)` in `try/catch` + stderr hint + functional soft-degrade (last resort only)
4. **Pre-ship install matrix** (if using a native dep):
   - Clean Windows VM (no VS Build Tools) + China-route network: install succeeds, CLI runs degraded.
   - Clean macOS (no Xcode CLT): install succeeds, graceful fallback.
   - Minimal Linux (Alpine / musl vs glibc): install succeeds, prebuild matches.

### PR Audit Checklist (must all be YES)

- [ ] Under `optionalDependencies` (not `dependencies`)?
- [ ] Every load site wrapped in `try/catch` with stderr hint?
- [ ] Soft-degrade produces useful output (doesn't just re-throw)?
- [ ] Tested on clean Windows without VS Build Tools behind restricted network?
- [ ] Perf benefit measured and dramatic?
- [ ] WASM alternative benchmarked and rejected with numbers?
- [ ] PR/spec records why rungs 1–4 were rejected?

---

## TypeScript DO / DON'T

- **DO**: explicit return types on all functions; `const` by default; `??` for defaults; `?.` for optional access; interfaces for structured data; `_` prefix for unused params.
- **DON'T**: `any`, non-null assertion (`x!`), `var`, `||` for defaults, implicit return types, or ignored ESLint/TS errors.
