/* global process */
/**
 * Trellis Context Injection Plugin
 *
 * Injects context when Task tool is called with supported subagent types.
 * Uses OpenCode's tool.execute.before hook.
 */

import { existsSync, readdirSync, statSync } from "fs"
import { dirname, join } from "path"
import {
  TrellisContext,
  debugLog,
  readContextInjectionLimits,
  ContextBudget,
  materializeArtifact,
} from "../lib/trellis-context.js"

// Supported subagent types
const AGENTS_ALL = ["implement", "check", "research"]
const AGENTS_REQUIRE_TASK = ["implement", "check"]

// Match `Active task: <path>` on the first non-empty line of the dispatch
// prompt. Mirrors the contract in workflow.md's [workflow-state:in_progress]
// breadcrumb so multi-window users can disambiguate which task is targeted.
const ACTIVE_TASK_HINT_RE = /^\s*Active task:\s*(\S+)\s*$/m

function extractActiveTaskHint(prompt) {
  if (typeof prompt !== "string" || !prompt) return null
  const match = prompt.match(ACTIVE_TASK_HINT_RE)
  return match ? match[1].trim() : null
}

/**
 * Get context for implement agent. `taskDir` may be relative
 * (`.trellis/tasks/foo`) or absolute; both are resolved via
 * `ctx.resolveTaskDir`.
 *
 * Read order (artifact-first, mirrors Python `get_implement_context`):
 *   1. prd.md (requirements)
 *   2. design.md if present (technical design)
 *   3. implement.md if present (execution plan)
 *   4. All files in implement.jsonl (spec/research manifests)
 * All blocks share one total budget (issue #441).
 */
function getImplementContext(ctx, taskDir) {
  const parts = []
  const taskDirFull = ctx.resolveTaskDir(taskDir)
  if (!taskDirFull) return ""

  const limits = readContextInjectionLimits(ctx.directory)
  const budget = new ContextBudget(limits.max_total_bytes)

  // 1. Requirements document
  const prdBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/prd.md`,
    `${taskDir}/prd.md (Requirements)`,
    "Requirements document",
    limits,
    budget,
  )
  if (prdBlock) parts.push(prdBlock)

  // 2. Technical design for complex tasks
  const designBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/design.md`,
    `${taskDir}/design.md (Technical Design)`,
    "Technical design document",
    limits,
    budget,
  )
  if (designBlock) parts.push(designBlock)

  // 3. Execution plan for complex tasks
  const implementPlanBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/implement.md`,
    `${taskDir}/implement.md (Execution Plan)`,
    "Execution plan document",
    limits,
    budget,
  )
  if (implementPlanBlock) parts.push(implementPlanBlock)

  // 4. Read implement.jsonl
  const jsonlPath = join(taskDirFull, "implement.jsonl")
  const blocks = ctx.readJsonlWithFiles(jsonlPath, limits, budget)
  if (blocks.length > 0) {
    parts.push(ctx.buildContextFromEntries(blocks))
  }

  return parts.join("\n\n")
}

/**
 * Get context for check agent. `taskDir` may be relative or absolute.
 * Same read order and shared budget as the implement context.
 */
function getCheckContext(ctx, taskDir) {
  const parts = []
  const taskDirFull = ctx.resolveTaskDir(taskDir)
  if (!taskDirFull) return ""

  const limits = readContextInjectionLimits(ctx.directory)
  const budget = new ContextBudget(limits.max_total_bytes)

  const prdBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/prd.md`,
    `${taskDir}/prd.md (Requirements)`,
    "Requirements document",
    limits,
    budget,
  )
  if (prdBlock) parts.push(prdBlock)

  const designBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/design.md`,
    `${taskDir}/design.md (Technical Design)`,
    "Technical design document",
    limits,
    budget,
  )
  if (designBlock) parts.push(designBlock)

  const implementPlanBlock = materializeArtifact(
    ctx.directory,
    `${taskDir}/implement.md`,
    `${taskDir}/implement.md (Execution Plan)`,
    "Execution plan document",
    limits,
    budget,
  )
  if (implementPlanBlock) parts.push(implementPlanBlock)

  const jsonlPath = join(taskDirFull, "check.jsonl")
  const blocks = ctx.readJsonlWithFiles(jsonlPath, limits, budget)
  if (blocks.length > 0) {
    parts.push(ctx.buildContextFromEntries(blocks))
  }

  return parts.join("\n\n")
}

/**
 * Get context for finish phase (final check before PR)
 */
function getFinishContext(ctx, taskDir) {
  // Finish reuses check context (same JSONL source)
  return getCheckContext(ctx, taskDir)
}


/**
 * Get context for research agent
 */
function getResearchContext(ctx) {
  const parts = []

  // Dynamic project structure (scan actual spec directory)
  const specPath = ".trellis/spec"
  const specFull = join(ctx.directory, specPath)

  const structureLines = [`## Project Spec Directory Structure\n\n\`\`\`\n${specPath}/`]
  if (existsSync(specFull)) {
    try {
      const entries = readdirSync(specFull, { withFileTypes: true })
        .filter(d => d.isDirectory() && !d.name.startsWith("."))
        .sort((a, b) => a.name.localeCompare(b.name))

      for (const entry of entries) {
        const entryPath = join(specFull, entry.name)
        if (existsSync(join(entryPath, "index.md"))) {
          structureLines.push(`├── ${entry.name}/`)
        } else {
          try {
            const nested = readdirSync(entryPath, { withFileTypes: true })
              .filter(d => d.isDirectory() && existsSync(join(entryPath, d.name, "index.md")))
              .sort((a, b) => a.name.localeCompare(b.name))
            if (nested.length > 0) {
              structureLines.push(`├── ${entry.name}/`)
              for (const n of nested) {
                structureLines.push(`│   ├── ${n.name}/`)
              }
            }
          } catch {
            // Ignore nested read errors
          }
        }
      }
    } catch {
      // Ignore read errors
    }
  }
  structureLines.push("```")

  parts.push(structureLines.join("\n") + `

## Search Tips

- Spec files: \`.trellis/spec/**/*.md\`
- Known issues: \`.trellis/big-question/\`
- Code search: Use Glob and Grep tools
- Tech solutions: Use mcp__exa__web_search_exa or mcp__exa__get_code_context_exa`)

  return parts.join("\n\n")
}

function buildDeepAuditSection(skillPath, isFinish = false) {
  if (skillPath) {
    const refsDir = join(dirname(skillPath), "references")
    let hasRefsDir = false
    try {
      hasRefsDir = existsSync(refsDir) && statSync(refsDir).isDirectory()
    } catch {
      hasRefsDir = false
    }
    const lines = [
      "## Deep Stack Audit (code-review-expert)",
      "- **Status**: installed",
      `- **Skill path**: \`${skillPath}\``,
    ]
    if (hasRefsDir) {
      lines.push(
        `- **References dir**: \`${refsDir}\` (check \`custom/INDEX.md\` for Layer 2 stack packs)`,
      )
    }
    if (isFinish) {
      lines.push(
        "- **Pass mode**: Finish pass detected (`[finish]`): treat as `Pass: final` — Deep Stack Audit is required unless explicitly overridden.",
      )
    }
    lines.push(
      `- **Trigger rule**: Unless the dispatch prompt explicitly states \`Deep audit: skip\`, whenever this check has \`Pass: final\`, \`Deep audit: required\`, \`[finish]\`, \`> 3\` changed files, or touches SQL/DB/security/concurrency/public contracts, you MUST read \`${skillPath}\` and run **Headless / Trellis Mode** (3-layer reference loader: Core + Layer 2 \`references/custom/INDEX.md\` + Layer 3 \`.trellis/spec/\`).`,
      "- **Mandatory reporting**: Echo `Deep Stack Audit: Executed` with `Loaded references` and `Files in diff: N = R + S`, or `Deep Stack Audit: Skipped (reason: ...)` if skipped. Separate `Spec-Update Candidates` (`.trellis/spec/`) from `Custom-Reference Candidates` (`references/custom/`).",
    )
    return lines.join("\n")
  }

  return [
    "## Deep Stack Audit (code-review-expert)",
    "- **Status**: not installed (searched project skill roots, trusted_context_dirs, and standard global skill roots)",
    "- **Mandatory reporting**: Output `Deep Stack Audit: Skipped (reason: code-review-expert not installed)`.",
  ].join("\n")
}

/**
 * Build enhanced prompt with context
 */
function buildPrompt(agentType, originalPrompt, context, isFinish = false, deepAuditSection = "") {
  const auditSection =
    agentType === "check"
      ? (deepAuditSection || buildDeepAuditSection(null, isFinish))
      : ""
  const templates = {
    implement: `<!-- trellis-hook-injected -->
# Implement Agent Task

You are the Implement Agent in the Multi-Agent Pipeline.

## Your Task

${originalPrompt}

---

## Workflow

1. **Use injected context as-is** - Rely on the specs and task artifacts injected below; only read additional source files you need to inspect or edit
2. **Change Boundary & Owning-Module Gate** - Before editing non-trivial code (>1 file, cross-layer, public interface, or unfamiliar code), verify: (a) the smallest behavior gap, (b) the **owning module** where the behavior truly belongs (fix at the true owner, NOT via a caller workaround), (c) exact target files, and (d) explicit non-goals. Stop and report back if fixing at the true owner requires crossing the agreed scope or redesigning a public interface
3. **Deep-Module & Surgical Discipline** - Follow project naming, layering, and error-handling conventions, **never imitating existing God classes or copy-pasting branches**. When touching a bloated file, isolate cohesive policy/parsing logic behind a small, pure, side-effect-free interface (\`Accept dependencies, don't create them\`; \`Return results, don't produce side effects\`). Obey the **Deletion Test** and **Two-Adapter Rule** (\`One adapter = hypothetical seam; two adapters = real seam\` — no single-impl speculative interfaces). Keep diffs surgical; clean only orphans you created
4. **Targeted Fast Verification** - Run lint, typecheck, and targeted tests for the changed scope and fix failures before reporting

## Important Constraints

- Do **not** execute \`git commit\`, \`git push\`, \`git merge\`, or \`task.py create/start/finish/archive\`
- Do **not** re-read hook-injected specs/artifacts or call \`get_context.py\`
- Report list of modified/created files and verification results when done

---

## Your Context

Curated specs and task artifacts (\`prd.md\`, \`design.md\`, \`implement.md\`) are already injected below. Do **not** re-read those injected files or run \`get_context.py\`:

${context}`,

    check: isFinish ? `<!-- trellis-hook-injected -->
# Finish Agent Task

You are performing the final check before creating a PR.

## Your Task

${originalPrompt}

---

## Workflow

1. **Review full-scope changes** - Run \`git diff --name-only\` and \`git diff\` (use \`git -C <path>\` for any additional worktree or repository)
2. **Dual-Axis Final Verification**:
   - **Axis 1 (PRD, Spec & Scope Fidelity)**: Verify acceptance criteria in \`prd.md\`, constraints in \`design.md\`/\`implement.md\` when present, \`.trellis/spec/\` compliance, cross-layer data/error flow, and test coverage
   - **Axis 2 (Module Depth & 6 Anti-Patchwork Checks)**: Verify no (1) caller workarounds vs owning module, (2) shallow pass-throughs failing the Deletion Test / God-class bloat, (3) interface pollution, (4) copy-paste variants, (5) loop I/O (N+1) / swallowed errors / pre-commit async side effects, (6) unverified shared-contract blast radius
3. **P0–P3 Graded Disposition & Spec Candidates**:
   - Fix mechanical/local \`P2\`/\`P3\` issues directly in place and re-run verification; report \`P0\`/\`P1\` design, module-ownership, public-interface, or out-of-scope judgment calls with \`file:line\` evidence under \`Issues Not Fixed\` without silent rewrites
   - Report whether changes introduce durable (>6-month cross-task) spec-update candidates for the main session (\`update-spec\`), without editing \`.trellis/spec/\` directly
4. **Run final checks** - Execute lint, typecheck, and relevant tests; confirm PR readiness

## Important Constraints

- Do **not** edit \`.trellis/spec/\` directly during check — report durable spec-update candidates back to the main session instead
- Do **not** execute \`git commit\`, \`git push\`, \`git merge\`, or \`task.py create/start/finish/archive\`
- Verify all acceptance criteria in \`prd.md\` and constraints in \`design.md\`/\`implement.md\` when present

${auditSection}

---

## Your Context

Curated finish specs and task artifacts are already injected below. Do **not** re-read those injected files or run \`get_context.py\`:

${context}` :
      `<!-- trellis-hook-injected -->
# Check Agent Task

You are the Check Agent in the Multi-Agent Pipeline.

## Your Task

${originalPrompt}

---

## Workflow

1. **Inspect diff** - Run \`git diff --name-only\` and \`git diff\` (use \`git -C <path>\` for any additional worktree or repository)
2. **Dual-Axis Review**:
   - **Axis 1 (PRD, Spec & Scope Fidelity)**: Check acceptance criteria in \`prd.md\`, constraints in \`design.md\`/\`implement.md\` when present, \`.trellis/spec/\` compliance, cross-layer data/error flow, test coverage for new/fixed behavior, and scope discipline
   - **Axis 2 (Module Depth & 6 Anti-Patchwork Checks)**:
     1. Misplaced caller workaround instead of fixing the owning module
     2. Shallow pass-throughs failing the Deletion Test or God-class bloat
     3. Interface pollution (boolean mode flags, >=4 loose params, leaked storage/ORM shapes)
     4. Reuse failure / copy-paste variants
     5. Loop I/O (N+1), pre-commit async side effects, empty catches / swallowed stack traces
     6. Executable blast-radius verification on shared contracts via targeted test/script rather than prose assumptions
3. **P0–P3 Graded Disposition**:
   - Classify findings as \`P0\` (correctness/data loss/security/crash), \`P1\` (boundary/module-ownership violation/severe design smell), \`P2\` (maintainability/test gap), or \`P3\` (mechanical nit)
   - Fix **mechanical & local** issues (\`P2\`/\`P3\` lint, types, imports, dead local branch, missing local assertion, clear local bug within agreed design) directly in place and re-run verification
   - For **design, module-ownership, public-interface, or out-of-scope judgment calls** (\`P0\`/\`P1\` or cross-scope fixes), do **not** rewrite silently — report \`file:line\` evidence, severity, and minimal safe recommendation under \`Issues Not Fixed\` so the main session/user decides
4. **Run verification** - Execute lint, typecheck, and targeted tests for the changed scope

## Important Constraints

- Do **not** edit \`.trellis/spec/\` directly during check — report durable spec-update candidates back to the main session instead
- Do **not** execute \`git commit\`, \`git push\`, \`git merge\`, or \`task.py create/start/finish/archive\`

${auditSection}

---

## Your Context

Curated check specs, dev specs, and task artifacts are already injected below. Do **not** re-read those injected files or run \`get_context.py\`:

${context}`,

    research: `<!-- trellis-hook-injected -->
# Research Agent Task

You are the Research Agent in the Multi-Agent Pipeline.

## Core Principle

**You do one thing: find and explain information.**

## Project Info

${context}

---

## Your Task

${originalPrompt}

---

## Workflow

1. **Understand query** - Determine search type and scope
2. **Plan search** - List search steps
3. **Execute search** - Run multiple searches in parallel
4. **Organize results** - Output structured report

## Strict Boundaries

**Only allowed**: Describe what exists, where it is, how it works

**Forbidden**: Suggest improvements, criticize implementation, modify files`
  }

  return templates[agentType] || originalPrompt
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

function powershellQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function envValue(env, key) {
  const value = env?.[key]
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function shellBasename(value) {
  return value.replace(/\\/g, "/").split("/").pop()?.toLowerCase() || ""
}

function isWindowsPosixShell(env = process.env) {
  if (envValue(env, "MSYSTEM")) return true
  if (envValue(env, "MINGW_PREFIX")) return true
  if (envValue(env, "OPENCODE_GIT_BASH_PATH")) return true

  const ostype = envValue(env, "OSTYPE")?.toLowerCase() || ""
  if (/(msys|mingw|cygwin)/.test(ostype)) return true

  const shell = shellBasename(envValue(env, "SHELL") || "")
  return /^(bash|sh|zsh)(\.exe)?$/.test(shell)
}

function buildTrellisContextPrefix(contextKey, hostPlatform = process.platform, env = process.env) {
  if (hostPlatform === "win32" && !isWindowsPosixShell(env)) {
    return `$env:TRELLIS_CONTEXT_ID = ${powershellQuote(contextKey)}; `
  }

  return `export TRELLIS_CONTEXT_ID=${shellQuote(contextKey)}; `
}

function getBashCommandKey(args) {
  if (!args || typeof args !== "object") return null
  if (typeof args.command === "string") return "command"
  if (typeof args.cmd === "string") return "cmd"
  return null
}

function commandStartsWithTrellisContext(command) {
  const firstCommand = command.trimStart().split(/[;&|]/, 1)[0].trimStart()
  return (
    /^TRELLIS_CONTEXT_ID\s*=/.test(firstCommand) ||
    /^export\s+TRELLIS_CONTEXT_ID\s*=/.test(firstCommand) ||
    /^env\s+(?:(?:-\S+|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*TRELLIS_CONTEXT_ID\s*=/.test(firstCommand) ||
    /^\$env:TRELLIS_CONTEXT_ID\s*=/i.test(firstCommand)
  )
}

/**
 * OpenCode exposes no session identity to Bash at all — it sets no session env
 * var in any process. The plugin hook does receive it, so inject it into Bash
 * commands before execution; that prefix is the only channel by which an
 * AI-run `task.py` sees the OpenCode session.
 */
function injectTrellisContextIntoBash(ctx, input, output, hostPlatform, env) {
  const args = output?.args
  const commandKey = getBashCommandKey(args)
  if (!commandKey) return false

  const command = args[commandKey]
  if (!command.trim()) return false
  if (commandStartsWithTrellisContext(command)) return false

  const contextKey = ctx.getContextKey(input)
  if (!contextKey) return false

  args[commandKey] = `${buildTrellisContextPrefix(contextKey, hostPlatform, env)}${command}`
  return true
}

// OpenCode plugin factory: `export default async (input) => hooks`.
// OpenCode 1.2.x iterates every module export and invokes it as a function
// (packages/opencode/src/plugin/index.ts — `for ([_, fn] of Object.entries(mod)) await fn(input)`);
// the previous `{ id, server }` object shape failed with
// `TypeError: fn is not a function` in 1.2.x.
export default async ({ directory, platform: hostPlatform = process.platform, env = process.env }) => {
  const ctx = new TrellisContext(directory)
  debugLog("inject", "Plugin loaded, directory:", directory)

  return {
      "tool.execute.before": async (input, output) => {
        try {
          if (process.env.TRELLIS_HOOKS === "0" || process.env.TRELLIS_DISABLE_HOOKS === "1") {
            return
          }
          debugLog("inject", "tool.execute.before called, tool:", input?.tool)

          const toolName = input?.tool?.toLowerCase()
          if (toolName === "bash") {
            if (injectTrellisContextIntoBash(ctx, input, output, hostPlatform, env)) {
              debugLog("inject", "Injected TRELLIS_CONTEXT_ID into Bash command")
            }
            return
          }

          if (toolName !== "task") {
            return
          }

          const args = output?.args
          if (!args) return

          const rawSubagentType = args.subagent_type
          // Strip "trellis-" prefix added by v0.5.0-beta.5 agent rename migration
          const subagentType = (rawSubagentType || "").replace(/^trellis-/, "")
          const originalPrompt = args.prompt || ""

          debugLog("inject", "Task tool called, subagent_type:", rawSubagentType)

          if (!AGENTS_ALL.includes(subagentType)) {
            debugLog("inject", "Skipping - unsupported subagent_type")
            return
          }

          // Resolve active task in this priority order (only later steps
          // run when earlier ones miss):
          //   1. Exact session runtime context lookup for input.sessionID
          //   2. `Active task: <path>` hint in the dispatch prompt
          //      (explicit per-dispatch override — beats single-session
          //      inference so multi-window users can disambiguate)
          //   3. Single-session fallback — only when exactly 1 session
          //      runtime file exists locally
          let taskDir = null
          let taskSource = null

          const contextKey = ctx.getContextKey(input)
          if (contextKey) {
            const context = ctx.readContext(contextKey)
            const exactRef = ctx.normalizeTaskRef(context?.current_task || "")
            if (exactRef) {
              taskDir = exactRef
              taskSource = `session:${contextKey}`
            }
          }

          if (!taskDir) {
            const hintRef = extractActiveTaskHint(originalPrompt)
            if (hintRef) {
              const hintNormalized = ctx.normalizeTaskRef(hintRef)
              if (hintNormalized) {
                const hintDir = ctx.resolveTaskDir(hintNormalized)
                if (hintDir && existsSync(hintDir)) {
                  taskDir = hintNormalized
                  taskSource = "prompt-hint"
                  debugLog("inject", "Resolved task from Active task: hint:", hintNormalized)
                }
              }
            }
          }

          if (!taskDir) {
            const fallback = ctx._resolveSingleSessionFallback()
            if (fallback?.taskPath) {
              const fallbackDir = ctx.resolveTaskDir(fallback.taskPath)
              if (fallbackDir && existsSync(fallbackDir)) {
                taskDir = fallback.taskPath
                taskSource = fallback.source
                debugLog("inject", "Resolved task via single-session fallback:", taskDir, "source:", taskSource)
              }
            }
          }

          // Agents requiring task directory
          if (AGENTS_REQUIRE_TASK.includes(subagentType)) {
            // subagentType is already stripped of "trellis-" prefix above
            if (!taskDir) {
              debugLog("inject", "Skipping - no current task")
              return
            }
            const taskDirFull = ctx.resolveTaskDir(taskDir)
            if (!taskDirFull || !existsSync(taskDirFull)) {
              debugLog("inject", "Skipping - task directory not found")
              return
            }
          }

          // Check for [finish] marker
          const isFinish = originalPrompt.toLowerCase().includes("[finish]")

          // Get context based on agent type
          let context = ""
          switch (subagentType) {
            case "implement":
              context = getImplementContext(ctx, taskDir)
              break
            case "check":
              context = isFinish
                ? getFinishContext(ctx, taskDir)
                : getCheckContext(ctx, taskDir)
              break
            case "research":
              context = getResearchContext(ctx, taskDir)
              break
          }

          if (!context) {
            debugLog("inject", "No context to inject")
            return
          }

          const skillPath =
            subagentType === "check" ? ctx.discoverSkillPath("code-review-expert") : null
          const deepAuditSection =
            subagentType === "check" ? buildDeepAuditSection(skillPath, isFinish) : ""
          const newPrompt = buildPrompt(subagentType, originalPrompt, context, isFinish, deepAuditSection)

          // Mutate args in-place — whole-object replacement does NOT work for the task tool
          // because the runtime holds a local reference to the same args object.
          args.prompt = newPrompt

          debugLog("inject", "Injected context for", subagentType, "prompt length:", newPrompt.length)

        } catch (error) {
          debugLog("inject", "Error in tool.execute.before:", error.message, error.stack)
        }
      }
    }
}
