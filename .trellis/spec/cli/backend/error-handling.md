# Error Handling

Top-level catch strategy, error patterns, and exit codes for the Trellis CLI.

## Strategy & Exit Codes

All command actions in `packages/cli/src/cli/index.ts` wrap execution in a top-level `try/catch`:

```typescript
.action(async (options: Record<string, unknown>) => {
  try {
    await commandAction(options);
  } catch (error) {
    console.error(
      chalk.red("Error:"),
      error instanceof Error ? error.message : error,
    );
    process.exit(1);
  }
});
```

- **Let errors bubble up** from utilities unless they can be handled meaningfully (avoid catch-and-rethrow wrappers that discard original context).
- **Always narrow `unknown`:** `error instanceof Error ? error.message : error` (never read `error.message` directly).
- **User-friendly output:** message only (no stack traces unless debugging), `chalk.red()` for errors, `chalk.yellow()` for warnings.
- **Exit codes:** `0` = success (implicit or explicit); `1` = any error condition.

## Error Patterns

1. **Top-level command catch** — shown above.
2. **Silent failure for truly optional operations** — empty `catch` with a comment explaining why ignoring is safe (e.g. `git config user.name` unavailable).
3. **Graceful degradation with warning** — print `chalk.yellow("Warning: ...")` and continue (e.g. optional developer init script fails).
4. **Return-based error signaling** — condition checks return structured booleans/objects (e.g. `checkPackageJson` returning `{ hasFrontend: false, hasBackend: false }`).
5. **Probe-based error distinction (404 vs transient)** — when an empty/error result selects a **different control-flow branch** (not just a fallback), never return a uniform `[]`. Return a discriminated result (e.g. `probeRegistryIndex` returning `{ templates, isNotFound }`: `404` → `isNotFound: true`, non-ok/throw → `isNotFound: false` so network timeouts are never misclassified as missing registries / direct-download mode).

```typescript
export async function probeRegistryIndex(indexUrl: string): Promise<{
  templates: SpecTemplate[];
  isNotFound: boolean;
}> {
  try {
    const res = await fetch(indexUrl, {
      signal: AbortSignal.timeout(TIMEOUTS.INDEX_FETCH_MS),
    });
    if (res.status === 404) return { templates: [], isNotFound: true };
    if (!res.ok) return { templates: [], isNotFound: false };
    const index = (await res.json()) as TemplateIndex;
    return { templates: index.templates, isNotFound: false };
  } catch {
    return { templates: [], isNotFound: false };
  }
}
```

## DO / DON'T

- **DO:** catch at command level; narrow `error`; exit `1` on errors; comment every empty `catch`; use `chalk.red` / `chalk.yellow`.
- **DON'T:** swallow errors silently without a comment; re-throw a generic message that hides the original error; dump stack traces; exit `0` on failure; return uniform `[]` for mode-switching logic.

## Common Mistakes

1. **Missing type guard:** accessing `error.message` on `unknown` fails TS checking and risks runtime errors.
2. **Catching too early:** `catch { throw new Error("Failed to read config"); }` destroys the underlying cause; let it bubble up.
3. **Uniform empty result on mode switches:** `fetchIndex` returning `[]` on both 404 and timeout silently flips callers to the wrong mode under poor network.
4. **Shortcut path inheriting downstream catch-all:** bypassing an interactive picker (e.g. `--template foo`) can still call a downstream helper (`findTemplate` → `fetchTemplateIndex`) that swallows timeouts as `[]`, producing a false "not found" / blank fallback. Action paths skipped into directly must use probe-quality error handling (`probeRegistryIndex`) matching the interactive path.
5. **Uncommented empty `catch`:** always explain why ignoring the failure is safe.
