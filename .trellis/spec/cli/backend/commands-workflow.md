# `trellis workflow` Command

`trellis workflow` lists and switches the project's active `.trellis/workflow.md`
template. It is the only command that deliberately replaces an existing
workflow variant in-place after init.

## Scenario: workflow marketplace templates and switcher

### 1. Scope / Trigger

Trigger: adding a user-facing command and init flags that change a runtime-parsed
template, marketplace lookup behavior, and `.trellis/.template-hashes.json`
ownership.

This spec applies when editing:

- `packages/cli/src/commands/workflow.ts`
- `packages/cli/src/utils/workflow-resolver.ts`
- `packages/cli/src/commands/init.ts` workflow-selection code
- `packages/cli/src/configurators/workflow.ts`
- `marketplace/workflows/**`
- workflow-related tests

### 2. Signatures

CLI signatures:

```text
trellis workflow
trellis workflow --list
trellis workflow --template <id>
trellis workflow --marketplace <source> --template <id>
trellis workflow --template <id> --force
trellis workflow --template <id> --create-new

trellis init --workflow <id>
trellis init --workflow-source <source> --workflow <id>
```

Resolver signatures:

```typescript
export const NATIVE_WORKFLOW_ID = "native";

export interface ResolvedWorkflowTemplate {
  id: string;
  type: "workflow";
  name: string;
  description?: string;
  path: string;
  content: string;
  source: "bundled" | "marketplace";
}

export interface WorkflowTemplateListing {
  id: string;
  type: "workflow";
  name: string;
  description?: string;
  path: string;
  source: "bundled" | "marketplace";
}

export function listWorkflowTemplates(options?: {
  source?: string;
}): Promise<{ templates: WorkflowTemplateListing[]; errorMessage?: string }>;

export function resolveWorkflowTemplate(
  id: string,
  options?: { source?: string },
): Promise<ResolvedWorkflowTemplate>;
```

Configurator signature:

```typescript
export interface WorkflowOptions {
  projectType: ProjectType;
  skipSpecTemplates?: boolean;
  packages?: DetectedPackage[];
  remoteSpecPackages?: Set<string>;
  workflowMdOverride?: string;
}
```

### 3. Contracts

Marketplace entries use `type: "workflow"` and point to one markdown file:

```json
{
  "id": "tdd",
  "type": "workflow",
  "name": "TDD Workflow",
  "description": "Trellis workflow variant that drives Phase 2 with one red / green / refactor behavior slice at a time",
  "path": "workflows/tdd/workflow.md",
  "tags": ["workflow", "tdd", "testing"]
}
```

Required built-ins:

- `native`
- `tdd`
- `channel-driven-subagent-dispatch`

Ownership contract:

- `native` is Trellis-managed. After writing it, refresh the
  `.trellis/workflow.md` hash with `updateHashes`.
- Every non-native workflow is user-managed local content. After writing it,
  remove `.trellis/workflow.md` from `.trellis/.template-hashes.json` with
  `removeHash`.
- Do not add `workflow.variant` or any other long-lived config field to make
  `trellis update` chase a selected variant. Switching is an explicit project
  action.

Runtime parser contract:

- Every workflow template must keep `## Phase Index`, `## Phase 1: Plan`,
  `#### X.Y` step headings, platform marker syntax, and all required
  `[workflow-state:*]` blocks.
- SessionStart, per-turn workflow-state hooks, `trellis-start`, and
  `get_context.py --mode phase` read the current `.trellis/workflow.md`; do not
  duplicate variant-specific behavior in hook scripts or skills.

Native source-of-truth contract:

- `packages/cli/src/templates/trellis/workflow.md` is the source of truth for
  native workflow.
- If `marketplace/workflows/native/workflow.md` exists, tests must enforce byte
  identity with the bundled native template.

### 4. Validation & Error Matrix

| Condition | Behavior |
|---|---|
| `trellis workflow --template <id>` and current workflow is modified | Exit 1 with guidance to use `--force` or `--create-new`; do not prompt, even on a TTY |
| Interactive `trellis workflow` picker and current workflow is modified | Prompt for overwrite, create-new, or skip |
| `--create-new` | Write a generated `workflow.md.new` file beside `.trellis/workflow.md`; do not change active workflow or hash file |
| `--force` | Overwrite active workflow and apply the native/non-native hash contract |
| Missing workflow id | Throw `WorkflowResolveError` / command error; CLI exits non-zero |
| Marketplace index fetch fails | List can still show bundled native with warning; resolve fails with workflow-specific error |
| Workflow entry path is missing, not `.md`, absolute, or contains `..` | Fail with workflow-specific error |
| `init --workflow missing-id` | Reject; do not print and return success |
| `init --workflow tdd` | Write marketplace content and remove `.trellis/workflow.md` hash |
| `trellis update` after switching to non-native | Treat workflow as modified/user-managed; never silently restore native |

### 5. Good/Base/Bad Cases

- Good: `trellis workflow --template tdd` replaces a pristine native workflow,
  removes the workflow hash, and later `trellis update` leaves TDD content in
  place.
- Base: `trellis init --workflow native` writes bundled native workflow and
  keeps `.trellis/workflow.md` hash-tracked.
- Bad: `trellis workflow --template tdd` writes TDD content and records the TDD
  hash. The next `trellis update` sees a pristine file and overwrites it with
  native workflow.

### 6. Tests Required

Unit tests:

- `resolveWorkflowTemplate("native")` returns bundled content without fetch.
- Marketplace workflow resolution fetches `index.json` and one markdown file.
- Missing id errors mention workflow templates, not spec templates.
- Invalid / escaping workflow paths fail before fetch or file read.

Integration tests:

- `init --workflow native` keeps `.trellis/workflow.md` hash-tracked.
- `init --workflow tdd` writes marketplace content and removes the hash.
- `init --workflow-source <source> --workflow custom-id` writes custom content.
- `init --workflow missing-id` rejects.
- `trellis workflow --template tdd` writes marketplace content and removes the
  hash.
- Explicit `--template` with modified workflow fails even when `stdin.isTTY` is
  true.
- `--create-new` writes a generated `workflow.md.new` file beside `.trellis/workflow.md` and does not touch the active
  workflow or hash.
- `trellis update` after switching to non-native does not restore native.
- Marketplace native mirror matches bundled native workflow when the mirror file
  exists.
- Real `marketplace/workflows/tdd/workflow.md` planning breadcrumbs include the
  TDD gates: observable behavior slices, public interface under test, and mock
  boundaries.

Runtime parsing validation:

```bash
python3 ./.trellis/scripts/get_context.py --mode phase
python3 ./.trellis/scripts/get_context.py --mode phase --step 2.1
python3 ./.trellis/scripts/get_context.py --mode phase --step 2.2 --platform codex
python3 ./.trellis/scripts/get_context.py --mode phase --step 2.1 --platform codex-sub-agent
python3 ./.trellis/scripts/get_context.py --mode phase --step 2.1 --platform claude
```

### 7. Wrong vs Correct

#### Wrong

```typescript
// Records non-native content as the pristine template hash.
fs.writeFileSync(".trellis/workflow.md", tddContent);
updateHashes(cwd, new Map([[PATHS.WORKFLOW_GUIDE_FILE, tddContent]]));
```

This makes `trellis update` auto-replace TDD with bundled native workflow later.

#### Correct

```typescript
fs.writeFileSync(".trellis/workflow.md", tddContent);
removeHash(cwd, PATHS.WORKFLOW_GUIDE_FILE);
```

Missing hash means update conservatively treats the workflow as user-managed and
routes it through the normal modified-file decision path.

#### Wrong

```typescript
if (isInteractive()) {
  await promptForOverwrite();
}
```

An explicit `trellis workflow --template tdd` can hang in a TTY even though it is
a scriptable command path.

#### Correct

```typescript
const explicitTemplate = Boolean(options.template);
if (explicitTemplate || !isInteractive()) {
  throw new WorkflowCommandError("... use --force or --create-new ...");
}
```

Only the no-argument interactive picker may prompt for conflict resolution.

---

## Scenario: workflow-owned `[trellis-continuation]` contract & multi-workflow runtime closure

### 1. Scope / Trigger

Trigger: any change to `/trellis:start`, `/trellis:continue`, `get_context.py --mode continuation`, multi-workflow resolution (`workflow_selection.py`), pre-shell ticket bridging (`inject-shell-session-context.py` / `active_task.py`), SessionStart `Full guide:` output, or sub-agent `task.py start` guardrails.

### 2. Signatures

```text
python3 ./.trellis/scripts/get_context.py --mode continuation [--platform <id>]
```

Python helpers (`common/workflow_phase.py`):

```python
class ContinuationContractError(ValueError):
    workflow_label: str
    reason: str

def extract_continuation(text: str, workflow_label: str = ".trellis/workflow.md") -> str
def get_continuation() -> str
```

### 3. Contracts

- **Single source of truth for resume routing**: Every workflow participating in active-task resumption defines exactly one non-empty `[trellis-continuation]...[/trellis-continuation]` block. Canonical entry templates (`common/commands/continue.md`, `common/commands/start.md`, `copilot/prompts/start.prompt.md`) stay workflow-neutral and delegate active-task continuation to `get_context.py --mode continuation --platform {{CLI_FLAG}}`.
- **Fail-closed extraction**: `get_context.py --mode continuation` resolves the active workflow via `workflow_selection.resolve_workflow_md()` (`task.json.workflow` → `.developer` → `config.yaml` → `.trellis/workflow.md`). On any contract violation it prints `invalid_continuation_contract (<path>): <reason>` to stderr and exits `2` — never falling back to native or legacy route tables.
- **SessionStart / Phase Index stripping**: `get_phase_index()`, shared/codex/copilot `session-start.py`, and OpenCode `session-utils.js` strip `[trellis-continuation]` in a separate pass without modifying the `[workflow-state:STATUS]` `\1` backreference regex, and render a dynamic repo-relative `Full guide: <resolved-rel-path>.`.
- **Pre-shell ticket bridge for `get_context.py`**: `inject-shell-session-context.py` uses `shlex.shlex(..., punctuation_chars=True)` to detect both `task.py {start,current,finish}` and `get_context.py` (including chained `;`/`&&`/`|` commands). `active_task._pending_ticket_matches_args()` allows `get_context.py` to consume matching fresh single-context tickets from the same repo so default output (`Workflow:` / `"workflow"`), `--mode phase`, and `--mode continuation` honor per-task workflow pins.
- **Sub-agent `task.py start` guardrails**: All platform `trellis-implement` / `trellis-check` templates forbid `task.py create/start/finish/archive`. `inject-subagent-context.py` enforces `fallback_requires_missing_identity=True` for `implement`/`check` (no cross-window borrowing when parent identity is explicit) and prepends `<trellis-subagent-guard>` when the parent has no bound task or the bound task is still in `planning` (including Codex `SubagentStart` for `planning`), while preserving `_exit_noop()` on outside-repo containment errors.

### 4. Validation & Error Matrix

| Condition | Behavior |
|---|---|
| Missing `[trellis-continuation]` block | Exit 2: `invalid_continuation_contract (<path>): missing [trellis-continuation] block` |
| Duplicate blocks (> 1) | Exit 2: `invalid_continuation_contract (<path>): duplicate [trellis-continuation] blocks` |
| Empty or whitespace-only body | Exit 2: `invalid_continuation_contract (<path>): empty [trellis-continuation] block` |
| Unclosed open / orphan close / nested / malformed tag | Exit 2 with matching structural reason |
| Multi-window concurrent `get_context.py` shell tickets (> 1 context key) | Safely degrades to `None` (no cross-window borrowing) |
| Parent with explicit unmatched identity spawns `trellis-implement` / `trellis-check` | No cross-window borrow; prepends `<trellis-subagent-guard>` soft warning |

### 5. Good/Base/Bad Cases

- **Good**: Custom `.trellis/workflows/review-first.md` pinned on `task.json.workflow` with valid `[trellis-continuation]`; `inject-shell-session-context.py` → `get_context.py --mode continuation` resolves the pinned variant without `TRELLIS_CONTEXT_ID`.
- **Base**: Bundled `native`, `marketplace/workflows/native`, `tdd`, and `channel-driven-subagent-dispatch` all pass `--mode continuation` and strip `[trellis-continuation]` from `--mode phase` / SessionStart.
- **Bad**: Custom workflow omits `[trellis-continuation]` → `get_context.py --mode continuation` exits `2` (`invalid_continuation_contract`) instead of silently falling back to `.trellis/workflow.md`.

### 6. Tests Required

- `packages/cli/test/scripts/workflow-selection.integration.test.ts`: all 7 invalid continuation contract shapes, fail-closed non-fallback, multi-workflow precedence, `--platform` filtering, SessionStart stripping + dynamic `Full guide:`, `get_context.py` workflow output, and shell-ticket bridge (including `;` chained commands + concurrent ambiguity degradation).
- `packages/cli/test/templates/trellis.test.ts`: native/tdd/channel-driven continuation contract validity, thin `start`/`continue` invariant (no hardcoded route rows), and all-platform `implement`/`check` `task.py` prohibition.
- `packages/cli/test/templates/research-prompt.test.ts`: `implement`/`check` unbound explicit parent no-borrow + `<trellis-subagent-guard>`, `planning` guard (PreToolUse + Codex `SubagentStart`), `in_progress` clean pass, and containment `_exit_noop`.
- `packages/cli/test/templates/opencode.test.ts`: `buildSessionContext` multi-workflow resolution, dynamic `Full guide:`, and CRLF-safe `[trellis-continuation]` stripping.

### 7. Wrong vs Correct

#### Wrong

```markdown
<!-- Inside common/commands/continue.md -->
- `status=in_progress` + implementation done, not yet checked → **2.2**
```

Hardcoding step numbers in canonical entry commands causes custom workflows (e.g. `2.2a` / `2.2b`) to drift back to native.

#### Correct

```bash
{{PYTHON_CMD}} ./.trellis/scripts/get_context.py --mode continuation --platform {{CLI_FLAG}}
```

Canonical entries remain workflow-neutral; each workflow owns its resumption rules inside `[trellis-continuation]`.

