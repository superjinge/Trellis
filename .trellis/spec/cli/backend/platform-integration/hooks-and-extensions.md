# Platform Integration — Shared Hooks & Extension-Backed Platforms

## Declaring a Shared Hook Is Half the Wiring

A hook script runs only when both halves agree:

1. **Distribution** — `SHARED_HOOKS_BY_PLATFORM` (`packages/cli/src/templates/shared-hooks/index.ts`), read by `collectSharedHooks(hooksPath, platform)` (`packages/cli/src/configurators/shared.ts`).
2. **Invocation** — literal `hooks/<hook-name>` in a non-`.md` platform config (`settings.json`, `hooks.json`, `config.json`, `.kiro.hook`, or agent JSON `hooks`).

Contracts:
- `SharedHookPlatform` union blocks extension-backed platforms (`pi`, `omp`, `opencode`) from `collectSharedHooks`.
- Declaration and config invocation must match bidirectionally; `hooksPath` must match the config's referenced directory.
- `packages/cli/test/templates/shared-hooks.test.ts` asserts both directions dynamically from `SHARED_HOOKS_BY_PLATFORM` (plus non-vacuity `declaring.length > 0`), Kiro/ZCode hook sets, zero duplicate top-level helpers, no `.current-task` reads, and no `BaseException` / empty `except: pass` in fail-open hooks. Markdown is excluded so doc tables never count as registrations.
- Kiro intentionally omits `inject-shell-session-context.py`: neither agent JSON (`hooks.{agentSpawn,userPromptSubmit}`) nor IDE `.kiro.hook` (`when.type`) exposes a pre-tool trigger.

## Extension-Backed Platform Support (Pi Reference)

For hosts with project-local JS/TS extensions (`hasHooks: true`, `hasPythonHooks: false`):
- `AI_TOOLS.pi`: `configDir: ".pi"`, `cliFlag: "pi"`, `hasPythonHooks: false`, `templateContext: { agentCapable: true, hasHooks: true }`.
- Outputs: `.pi/settings.json`, `.pi/prompts/trellis-<command>.md`, `.agents/skills/<skill>/SKILL.md`, `.pi/agents/trellis-<agent>.md`, `.pi/extensions/trellis/index.ts`.
- Never copy `shared-hooks/*.py` into `.pi/` (`fs.existsSync(".pi/hooks") === false`).
- Register sub-agent-capable platforms in `Platform` and `_SUBAGENT_CONFIG_DIRS` in both script trees (`packages/cli/src/templates/trellis/scripts/` and `.trellis/scripts/`, byte-identical per `spec-invariants.test.ts`).
- Hash exclusion drops `.trellis/spec/` only, never skills containing `spec/` (e.g., `trellis-update-spec`).

| Trellis concept | Pi surface |
| --- | --- |
| Session start | `session_start` (notify-only; no prompt mutation) |
| Startup context | `before_agent_start.systemPrompt`: memoized per context key (`<session-context>`, adaptive `<first-reply-notice>`, `<session-overview>`, `<trellis-workflow>`, `<ready>`) |
| Task context | `systemPrompt` holds first-use snapshot; later edits emit hidden persisted `<trellis-task-context-update>` |
| Per-turn breadcrumb | `before_agent_start.message` hidden custom msg (`<workflow-state>` + `<session-overview>` from `TurnContextCache`), deduped |
| Bash identity | `tool_call` prefixes `export TRELLIS_CONTEXT_ID=<context-key>;` via `injectTrellisContextIntoBash()` |
| Sub-agent dispatch | `trellis_subagent` tool (`promptSnippet`/`promptGuidelines = SUBAGENT_DISPATCH_PROTOCOL`), forwards `TRELLIS_CONTEXT_ID` |

**Cache-stability invariant**: `systemPrompt` contributions MUST be byte-identical across turns (any change invalidates prefix cache from byte 0). Deliver volatile state only via persisted `before_agent_start.message` when changed. Never register `input` for runtime context injection or append runtime messages in `context`.

**Regex parity**: TS `WF_RE` (`packages/cli/src/templates/pi/extensions/trellis/index.ts.txt`) must match Python `_TAG_RE` on shared `workflow.md` fixtures.

## Pi Sub-Agent Launcher

Spawn via resolved CLI JS entrypoint (avoids Windows npm-shim `ENOENT`) and pass prompts via stdin (avoids argv limits; `toPiPromptArgument` must stay absent):

```typescript
spawn(invocation.command, [...invocation.argsPrefix, "--mode", "json", "-p", "--no-session"], {
  cwd: projectRoot,
  env: { ...process.env, TRELLIS_CONTEXT_ID: contextKey },
  stdio: ["pipe", "pipe", "pipe"],
  windowsHide: true,
});
child.stdin?.end(prompt);
```

Contracts:
- `resolvePiInvocation()`: `TRELLIS_PI_CLI_JS` is authoritative (missing target rejects naming env var and path). Else searches `process.argv` (`pi-coding-agent/dist/cli.js`), `npm_config_prefix`/`NPM_CONFIG_PREFIX`, `APPDATA/npm`, `PATH` (plus parent, `parent/lib`). Fallback: `{ command: "pi", argsPrefix: [] }`.
- Frontmatter: parse `model`, `thinking`, `fallbackModels` from `.pi/agents/*.md`; `isTrellisAgent()` checks `.pi/agents/trellis-{agent}.md` before spawn. Per-call `model`/`thinking` override frontmatter (`--model <model>:<thinking>` if unsuffixed, unchanged if suffixed, `--thinking <level>` if thinking-only).
- Abort: pre-aborted rejects before spawn; post-spawn kills child and rejects `pi subagent cancelled`.
- **Result boundary**: `runPi(...) -> Promise<{ output: string; failed: boolean }>` succeeds only on exit `0`, observed `agent_end`, and no unrecovered assistant `error`/`aborted` stop reason or `errorMessage` (later non-error message clears transient error). `toolUse` text is progress only; missing `agent_end` fails even with prior text. Diagnostics outrank earlier text; never expose raw JSON event stdout. Failed/cancelled details return `isError: true` from `tool_result` and halt chains.
- Caps: bound stdout/stderr buffers; `limitOutput(text)` caps single and parallel aggregate results at 65,536 UTF-8 bytes including truncation notice.

## Pi & Antigravity Runtime Contracts

- **`_is_usable_trellis_dir` / `isUsableTrellisDir`**: excludes global stores (`~/.trellis/{channels,spec-inject}`) and empty stubs across `common/paths.py`, shared hooks, and extensions (`pi`, `omp`, `opencode`). Home-dir `.trellis/` requires a real marker (`workflow.md`, `workflows`, `scripts`, `tasks`, `spec`, `config.yaml`, `workspace`, `.developer`, `.version`, `.template-hashes.json`, `.runtime`).
- **Multi-workspace Antigravity hooks**: `session-start.py`, `inject-workflow-state.py`, `inject-shell-session-context.py`, `guard-workflow-write.py` iterate ALL `workspacePaths`.
  - `guard-workflow-write.py`: checks `anchored.parent` before `cwd`/`workspacePaths`; `_trusted_workspace_roots` / `_is_trusted_scripts_root` restrict script execution to trusted roots.
  - `inject-shell-session-context.py`: extracts leading `cd <dir> &&|;|\n`, prefers absolute script paths in commands, matches linked worktree roots across all workspaces.
  - `inject-workflow-state.py`: fails open (`none` stub) only for `ImportError` on `common`/`common.active_task`; warns to stderr on unexpected transitive import errors.
- **Antigravity custom agent frontmatter** (`packages/cli/src/templates/antigravity/agents/` → `.agents/agents/`, enforced by `spec-invariants.test.ts`): `subagent: true`, `mainAgent: false`, explicit verified `tools:` list (`read_file`, `edit_file`, `write_file`, `run_command`, plus `search_web` for `trellis-research`); omit `excludeDefaultComponents` to preserve `send_message`.
- **Pi agents & `tool_call` guards**:
  - Built-in Pi agent templates omit rigid `tools:` allowlists so children inherit extension tools (`trellis-research.md` enforces `<!-- trellis-hook-injected -->` and `Write ALLOWED` / `Write FORBIDDEN` via prompt).
  - `trellis_subagent` emits `<!-- trellis-hook-injected -->` for children; main session receives `buildMainTaskContext` spec index.
  - `pi.on("tool_call")` blocks generic `Agent`/`subagent`/`task` calls targeting installed `trellis-*` agents case-insensitively (`detectGenericSubagentMisdispatch`) and guards `.trellis/workflow.md`, `.trellis/workflows/*`, and `.trellis/.template-hashes.json` writes (`guardWorkflowWrite`), covering cross-repo absolute targets, symlink escapes inside `.trellis/`, prospective content (`write`/`write_file` incl. append, `edit`/`edit_file` with `oldText`/`old_string`/`Target` and `edits`/`Edits`, `copy`/`move`), trusted-workspace script execution, and stderr failure warnings.
