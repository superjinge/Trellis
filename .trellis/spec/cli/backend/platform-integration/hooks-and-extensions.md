# Platform Integration — Shared Hooks & Extension-Backed Platforms

## Declaring a shared hook is half the wiring

### 1. Scope / Trigger

Infra wiring: a hook script only runs if two independent things agree — the
distribution table that puts the file on disk, and the platform's own hook
config that invokes it. Those cannot be derived from one another, because each
vendor defines its own config format. A script on disk that nothing invokes is
indistinguishable from success: the file is there, the test that checks the
file is there passes, and the feature does nothing.

### 2. Signatures

```typescript
// templates/shared-hooks/index.ts:95-149 — the distribution half
export const SHARED_HOOKS_BY_PLATFORM: Record<
  SharedHookPlatform,
  readonly SharedHookName[]
>;

// configurators/shared.ts:571 — reads that table into the platform's map
export function collectSharedHooks(
  hooksPath: string,
  platform: SharedHookPlatform,
): Map<string, string>;
```

The invocation half has no shared signature — it is a literal inside each
platform's own config template (`settings.json`, `hooks.json`, `config.json`,
`.kiro.hook`, the agent JSON's `hooks` object …).

### 3. Contracts

- `SharedHookPlatform` is a string-union type, so a platform not in the union
  cannot be passed to `collectSharedHooks` at all. That is the guard for
  extension-backed platforms.
- Declaring `"inject-shell-session-context.py"` for a platform obliges its
  config template to invoke `hooks/inject-shell-session-context.py` on
  whichever pre-shell event the host publishes.
- The reverse also binds: a config that invokes a shared hook the platform does
  not declare points at a path that will never exist on disk.
- The hooks path passed to `collectSharedHooks` must be the same directory the
  config template references. There is no cross-check on that string beyond the
  substring match below, so a typo in one of the two shows up as a build
  failure, not a runtime one.

### 4. Validation & Error Matrix

Both directions are asserted in `test/templates/shared-hooks.test.ts:97-155`.
"Registration" means a non-`.md` file in the platform's template map contains
the substring `hooks/<hook-name>` — markdown is excluded because reference
tables name the file without invoking it.

| Condition | Failure |
| --- | --- |
| Platform declares the hook, no config template invokes it | "`<platform>` declares … but no `<platform>` config template invokes it — the script would be installed and never run" |
| Config template invokes it, platform does not declare it | "`<platform>` invokes … but does not declare it — the config points at a script that is never installed" |
| The filter stops matching anything (renamed hook, changed path shape) | `expect(declaring.length).toBeGreaterThan(0)` fails first, so the suite cannot pass vacuously |
| Platform in `SHARED_HOOKS_BY_PLATFORM` matches no `AI_TOOLS` cliFlag | `registrationsOf` throws |
| Platform collects no templates | `registrationsOf` throws — its config cannot be checked |

### 5. Good / Base / Bad Cases

- **Good** — a platform gains a pre-shell event: add it to the table *and* add the invocation to its config template, in the same change. The test proves both halves landed.
- **Base** — Kiro. Deliberately **not** wired: neither of its two hook surfaces (CLI agent JSON `hooks.{agentSpawn,userPromptSubmit}` and IDE `.kiro.hook` `when.type`) publishes a pre-tool trigger, and an unknown key in the agent JSON risks the whole agent failing to load. The probe that would settle it is recorded in the declaration comment — run Kiro, check its hook trigger list.
- **Bad** — declaring the hook and "wiring it later". The file ships, `trellis update` starts managing it, users see it in their repo, and nothing calls it. This is precisely the state the test now makes unreachable.

### 6. Tests Required

- Both direction assertions above, derived from `SHARED_HOOKS_BY_PLATFORM` — never from a hard-coded platform list.
- A non-vacuity assertion on the filter itself. Without it, renaming the hook turns every other assertion into a no-op that still passes.
- Per-platform registration tests for the hooks whose config shape is unusual (`shared-hooks.test.ts` has explicit ones for kiro and zcode).

### 7. Wrong vs Correct

#### Wrong

```typescript
// shared-hooks/index.ts
foo: ["session-start.py", "inject-shell-session-context.py"],
```

with `templates/foo/hooks.json` unchanged. `.foo/hooks/inject-shell-session-context.py` is written, hash-tracked, and never executed.

#### Correct

```typescript
// shared-hooks/index.ts
foo: ["session-start.py", "inject-shell-session-context.py"],
```

```jsonc
// templates/foo/hooks.json — the other half
{
  "beforeShellExecution": [
    { "command": "{{PYTHON_CMD}} .foo/hooks/inject-shell-session-context.py" }
  ]
}
```

---

## Scenario: Extension-Backed Platform Support

### 1. Scope / Trigger

Use this pattern when a platform provides project-local JS/TS extension events and custom tools rather than Trellis-compatible Python hooks. Pi Agent is the reference implementation.

### 2. Signatures

TypeScript registry:

```typescript
AI_TOOLS.pi = {
  configDir: ".pi",
  cliFlag: "pi",
  hasPythonHooks: false,
  templateContext: {
    agentCapable: true,
    hasHooks: true,
  },
};
```

Configurator output:

```text
.pi/settings.json
.pi/prompts/trellis-<command>.md
.agents/skills/<skill>/SKILL.md
.pi/agents/trellis-<agent>.md
.pi/extensions/trellis/index.ts
```

Runtime script registry:

```python
Platform = Literal[..., "pi", "zcode"]
_SUBAGENT_CONFIG_DIRS = (..., ".pi", ".zcode")
```

### 3. Contracts

Extension-backed platforms MUST NOT receive `.trellis/templates/shared-hooks/*.py` under their config directory. Their hook-equivalent behavior belongs in generated extension source.

For Pi Agent:

| Trellis concept                    | Pi surface                                                                                                                                                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session start                      | `session_start` extension event (notify-only; context-key is established but no prompt mutation)                                                                                                                                                                      |
| Per-turn workflow-state breadcrumb | `before_agent_start.message` hidden custom message — persists cached `<workflow-state>` + `<session-overview>` from `getTurnCtx()` without showing it in the UI; skipped when identical to the last persisted runtime context (dedup)                                |
| Startup context                    | `before_agent_start` builds compact SessionStart-equivalent context (`<session-context>`, adaptive `<first-reply-notice>`, `<session-overview>`, `<trellis-workflow>`, `<ready>`) once per context key, memoizes it, and contributes the identical bytes to `systemPrompt` on every turn |
| Per-agent-invocation context       | `before_agent_start.systemPrompt` carries a per-context-key snapshot of task context (PRD + jsonl) taken on first use; later on-disk task changes are delivered through `before_agent_start.message` as `<trellis-task-context-update>` persisted messages           |
| Per-Bash-tool session identity     | `tool_call` extension event; mutates `event.input.command` in place via `injectTrellisContextIntoBash()` to prefix `export TRELLIS_CONTEXT_ID=<context-key>;`                                                                                                         |
| Sub-agent dispatch                 | custom `trellis_subagent` tool with `promptSnippet`/`promptGuidelines = SUBAGENT_DISPATCH_PROTOCOL`; resolves the Pi CLI JS entrypoint when possible, runs `--mode text -p --no-session`, sends the delegated prompt through stdin, and forwards `TRELLIS_CONTEXT_ID` |

The compact model-visible context injection point is `before_agent_start.message`; it uses `TurnContextCache` so the same request path does not re-spawn the default `get_context.py` session-context call unnecessarily. Pi does not register a Trellis `input` handler for runtime context injection, so user text is not rewritten. The existing Pi `context` event may establish the context key, but it must not append Trellis runtime messages because request-local messages are not persisted and can break provider prefix cache. See "Class-3 injection points (Pi extension)" below the modes table for the runtime contract.

Cache-stability invariant: everything the extension contributes to `systemPrompt` must be byte-identical across every turn of a session (provider prefix caches invalidate from byte 0 on any system prompt change). Startup context and task context are therefore memoized per context key; anything volatile (workflow breadcrumb, session overview, task-doc changes) is delivered exclusively through persisted `before_agent_start.message` custom messages, and only when its content differs from the last persisted copy.

If `agentCapable` is true, `task.py create` must seed `implement.jsonl` / `check.jsonl`, and generated sub-agent definitions or extension code must consume those files.

### 4. Validation & Error Matrix

| Condition                                                                     | Behavior                                                                                |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `hasHooks: true` and `hasPythonHooks: false`                                  | Init does not run Windows Python hook detection for the platform                        |
| Platform can spawn Trellis sub-agents                                         | Add config dir to `_SUBAGENT_CONFIG_DIRS`                                               |
| Platform cannot consume JSONL context                                         | Keep it out of `_SUBAGENT_CONFIG_DIRS` even if it has commands/skills                   |
| Generated extension source is tracked                                         | `collectTemplates()` must include the same path written by `configure{Platform}`        |
| Extension path contains `spec/` in a skill name such as `trellis-update-spec` | Template hash exclusion must not drop it; only `.trellis/spec/` is user-owned spec data |
| Platform uses extension hooks                                                 | Do not copy Python hook files into the platform config dir                              |

### 5. Good / Base / Bad Cases

Good:

```text
.pi/extensions/trellis/index.ts
.pi/agents/trellis-implement.md
.agents/skills/update-spec/SKILL.md
```

Base:

```text
.pi/prompts/trellis-continue.md
.pi/settings.json
```

Bad:

```text
.pi/hooks/session-start.py
.pi/hooks/inject-subagent-context.py
```

### 6. Tests Required

Add or update tests that assert:

- `AI_TOOLS.<platform>` has the expected `configDir`, `cliFlag`, `agentCapable`, `hasHooks`, and `hasPythonHooks`.
- `configurePlatform("<platform>")` writes every generated file and writes no Python hook files for extension-backed platforms (canonical assertion: `expect(fs.existsSync(".pi/hooks")).toBe(false)` in `test/configurators/platforms.test.ts`).
- `collectPlatformTemplates("<platform>")` matches init output paths.
- `init({ <flag>: true })` creates platform assets and tracks hashes for all generated templates.
- `get_context.py --mode phase --platform <platform>` routes to sub-agent-capable workflow blocks when `agentCapable` is true.
- Runtime script copies (`src/templates/trellis/scripts/**` and live `.trellis/scripts/**`) both recognize the platform.
- The generated extension registers handlers for the Pi runtime surfaces (`before_agent_start`, `context`, `tool_call`) plus the `subagent` custom tool with `promptSnippet`/`promptGuidelines` set to the dispatch protocol constant, and does not register `input` for Trellis runtime context injection.
- The TS-port workflow-state regex (`WF_RE` in `templates/pi/extensions/trellis/index.ts.txt:1072`) matches the same status names and body content as the Python `_TAG_RE` on a shared fixture from `templates/trellis/workflow.md`.

### 7. Wrong vs Correct

#### Wrong

```typescript
for (const [k, v] of collectSharedHooks(".pi/hooks", "pi")) {
  files.set(k, v);
}
```

This installs Python hooks into a platform whose hook surface is a TypeScript extension API. (It would not even compile — `pi` is not a `SharedHookPlatform` — which is the intended guard.)

#### Correct

```typescript
files.set(".pi/extensions/trellis/index.ts", getExtensionTemplate());
```

Extension-backed platforms keep hook-equivalent behavior in platform-native extension files and test those files as templates.

---

## Scenario: Pi Sub-Agent Launcher

### 1. Scope / Trigger

Use this contract when `.pi/extensions/trellis/index.ts` launches a nested Pi process for the Trellis `subagent` tool.

This is Windows-sensitive runtime integration. Node `spawn("pi", ...)` can fail with `ENOENT` when Pi is installed through an npm shim instead of a real `pi.exe`, and passing the full delegated prompt as an argv value can hit platform argument-length limits.

### 2. Signatures

Launcher resolver:

```typescript
interface PiInvocation {
  command: string;
  argsPrefix: string[];
}

function resolvePiInvocation(): PiInvocation;
```

Nested launch:

```typescript
spawn(
  invocation.command,
  [...invocation.argsPrefix, "--mode", "json", "-p", "--no-session"],
  {
    cwd: projectRoot,
    env: { ...process.env, TRELLIS_CONTEXT_ID: contextKey },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  },
);
```

### 3. Contracts

| Field / Env         | Contract                                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRELLIS_PI_CLI_JS` | Optional absolute or relative path to `@mariozechner/pi-coding-agent/dist/cli.js`; if set, it is authoritative                                                                                                       |
| `command`           | `process.execPath` when a CLI JS entrypoint is resolved; otherwise `"pi"` fallback                                                                                                                                   |
| `argsPrefix`        | `[cliJs]` for resolved JS entrypoint; `[]` for fallback                                                                                                                                                              |
| Prompt transport    | Write delegated prompt to `child.stdin`, never as a positional argv prompt                                                                                                                                           |
| Output mode         | Use `--mode json`; parse events into run state and never return raw event stdout                                                                                                                           |
| Context             | Forward `TRELLIS_CONTEXT_ID` into the child env when available                                                                                                                                                       |
| Agent config        | Parse `model`, `thinking`, and `fallbackModels` from `.pi/agents/*.md` frontmatter                                                                                                                                   |
| Per-call overrides  | `trellis_subagent` tool input may override frontmatter with `model` and `thinking`                                                                                                                                   |
| Agent validation    | `isTrellisAgent()` checks `existsSync(.pi/agents/trellis-{agent}.md)` before spawn; invalid → returns error text listing community alternatives                                                                      |
| Model/thinking args | If model and thinking are present and model has no thinking suffix, pass `--model <model>:<thinking>`; if model already has a suffix, pass it unchanged; if thinking exists without model, pass `--thinking <level>` |
| Output buffers      | Bound stdout event-line buffering and stderr collection; cap final results at 64 KiB of valid UTF-8                                                                                                                                  |

Candidate JS entrypoint lookup should cover:

```text
process.argv entries ending in pi-coding-agent/dist/cli.js
npm_config_prefix / NPM_CONFIG_PREFIX
APPDATA/npm
PATH entries, their parent directories, and parent/lib variants
```

### 4. Validation & Error Matrix

| Condition                                      | Behavior                                                                             |
| ---------------------------------------------- | ------------------------------------------------------------------------------------ |
| `TRELLIS_PI_CLI_JS` points to an existing file | Launch with `process.execPath` and `[cliJs, "--mode", "json", "-p", "--no-session"]` |
| `TRELLIS_PI_CLI_JS` points to a missing file   | Reject with an error naming `TRELLIS_PI_CLI_JS` and the resolved missing path        |
| A candidate CLI JS entrypoint exists           | Launch with `process.execPath` and the candidate path                                |
| No candidate CLI JS entrypoint exists          | Fall back to `spawn("pi", ["--mode", "json", "-p", "--no-session"])`                 |
| `AbortSignal` is already aborted               | Reject before spawning                                                               |
| `AbortSignal` fires after spawn                | Kill the child and reject with `pi subagent cancelled`                               |
| Child exits non-zero                           | Fail with the assistant error, stderr, or an exit-code diagnostic; never stdout                           |
| stdout event lines / stderr exceed limits                    | Keep bounded parser/diagnostic buffers; raw events remain internal                |

#### Pi result boundary (#625, #626, #636)

- `runPi(...) -> Promise<{ output: string; failed: boolean }>` accepts success
  only after exit code zero, an observed `agent_end`, and no unrecovered
  assistant `error` / `aborted` stop reason or non-empty `errorMessage`.
- Assistant `error` sets run status `failed`; `aborted` sets `cancelled`.
  `agent_end` preserves those states. A later non-error assistant message
  clears a transient error, so a successful retry can recover.
- Assistant `toolUse` text remains progress text and never becomes `finalText`.
  Missing `agent_end` is a failure even if earlier assistant text exists.
- Failure diagnostics take precedence over earlier assistant text. Neither
  zero nor nonzero exits may expose raw JSON event stdout. Failed/cancelled
  run details cause the existing `tool_result` hook to return `isError: true`,
  and chain execution stops.
- `limitOutput(text: string) -> string` caps final text and tool content at
  65,536 bytes including its truncation notice, backing off at UTF-8 boundaries.
  `runSubagent` caps the aggregate parallel result as well as individual runs.
- Base: terminal assistant text plus `agent_end` returns that text. Good:
  an intermediate error followed by a successful final turn returns success.
  Bad: exit zero after a tool call without `agent_end` must not return success
  or preliminary text.
- Regression fixtures: real child processes cover missing `agent_end`,
  error/abort at exit zero, recovered retries, nonzero exit without stderr,
  tool-use text, chain termination, and single/parallel UTF-8 output limits.
  Compare only the changed result-boundary regions between template and
  dogfood copies; preserve pre-existing unrelated differences.

### 5. Good / Base / Bad Cases

Good:

```typescript
const invocation = resolvePiInvocation();
const child = spawn(
  invocation.command,
  [...invocation.argsPrefix, "--mode", "json", "-p", "--no-session"],
  { stdio: ["pipe", "pipe", "pipe"] },
);
child.stdin?.end(prompt);
```

Base:

```typescript
return { command: "pi", argsPrefix: [] };
```

Bad:

```typescript
spawn("pi", ["--mode", "json", "-p", "--no-session", prompt]);
```

### 6. Tests Required

Add or update template/configurator tests that assert:

- the generated extension contains `resolvePiInvocation`, `TRELLIS_PI_CLI_JS`, `process.execPath`, `APPDATA`, npm prefix lookup, and PATH splitting by `delimiter`;
- the generated extension writes the prompt through `child.stdin?.end(prompt)`;
- the generated extension contains bounded stdout/stderr collectors;
- the old argv launcher and `toPiPromptArgument` are absent;
- `.pi/extensions/trellis/index.ts` stays byte-for-byte aligned with `src/templates/pi/extensions/trellis/index.ts.txt`;
- the dogfood extension compiles as TypeScript independently of the package build.

### 7. Wrong vs Correct

#### Wrong

```typescript
spawn("pi", [
  "--mode",
  "json",
  "-p",
  "--no-session",
  toPiPromptArgument(prompt),
]);
```

This depends on direct executable lookup for `pi` and uses argv for an unbounded generated prompt.

#### Correct

```typescript
const invocation = resolvePiInvocation();
const child = spawn(
  invocation.command,
  [...invocation.argsPrefix, "--mode", "json", "-p", "--no-session"],
  { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
);

child.stdin?.end(prompt);
```

Resolve npm-shim installs through the real JS entrypoint when possible, keep `pi` as the compatibility fallback, and transport generated prompts through stdin.

---


## Pi & Antigravity Runtime Contracts (2026-12-31)

- **Project-root recognition (`_is_usable_trellis_dir` / `isUsableTrellisDir`)**:
  Excludes global Trellis stores (`~/.trellis/{channels,spec-inject}`) and empty/global-only
  `.trellis/` stubs in linked worktrees across `common/paths.py`, all shared hooks, and
  extension runtimes (`pi`, `omp`, `opencode`). Home-dir `.trellis/` requires a real project
  marker (`workflow.md`, `workflows`, `scripts`, `tasks`, `spec`, `config.yaml`, `workspace`,
  `.developer`, `.version`, `.template-hashes.json`, `.runtime`).
- **Multi-workspace Antigravity hook resolution**:
  - `session-start.py`, `inject-workflow-state.py`, `inject-shell-session-context.py`, and
    `guard-workflow-write.py` iterate ALL `workspacePaths` entries instead of stopping at `[0]`.
  - `guard-workflow-write.py` checks `anchored.parent` BEFORE `cwd` and `workspacePaths` so
    writes targeting workspace #2 are always validated against workspace #2; `_trusted_workspace_roots`
    and `_is_trusted_scripts_root` restrict workflow validation script execution to trusted
    workspace roots rather than untrusted directories referenced in payload paths.
  - `inject-shell-session-context.py` extracts leading `cd <dir> &&|;|\n` targets and prefers
    absolute script paths invoked in commands (e.g. `/repoB/.trellis/scripts/task.py`) while
    matching linked worktree roots across all candidate workspaces.
  - `inject-workflow-state.py` fails open with a `none` active-task stub only for
    `ImportError` on `common` / `common.active_task` and prints a stderr warning for unexpected
    transitive import errors.
- **Pi agent templates & `tool_call` guards**:
  - Built-in Pi agent templates (`trellis-{implement,check,research}.md`) omit rigid `tools:`
    allowlists so child Pi sessions inherit extension tools (such as `pi-hashline-edit-pro`).
    Custom user `.pi/agents/*.md` files may still specify `tools:`.
  - `trellis-research.md` honors `<!-- trellis-hook-injected -->` and explicit `Write ALLOWED` /
    `Write FORBIDDEN` scope limits (prompt-enforced rather than hard `tools:` allowlist).
  - `trellis_subagent` emits `<!-- trellis-hook-injected -->` for child agents while the main
    session receives a lean curated spec index (`buildMainTaskContext`).
  - `pi.on("tool_call")` blocks generic `Agent`/`subagent`/`task` calls targeting installed
    `trellis-*` agents case-insensitively (`detectGenericSubagentMisdispatch`) and validates
    `.trellis/workflow.md`, `.trellis/workflows/*`, and `.trellis/.template-hashes.json` writes
    (`guardWorkflowWrite`), including cross-repo absolute targets, symlink escapes inside
    `.trellis/`, prospective content reconstruction for `write`/`write_file` (incl. append),
    `edit`/`edit_file` (`oldText`/`old_string`/`Target` and `edits`/`Edits`), and `copy`/`move`,
    plus trusted-workspace script execution and stderr warnings on failure.
