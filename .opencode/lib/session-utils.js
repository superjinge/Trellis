/* global console, process */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "fs"
import { join, relative } from "path"
import { execFileSync } from "child_process"
import { platform } from "os"
import { debugLog, findTrellisRoots, probeMainWorktreeRoot } from "./trellis-context.js"

const PYTHON_CMD = platform() === "win32" ? "python" : "python3"
const WORKFLOW_ID_RE = /^[A-Za-z0-9_-]+$/
const DEFAULT_WORKFLOW_RE = /^default_workflow:\s*(['"]?)([A-Za-z0-9_-]+)\1\s*(?:#.*)?$/m

function isGitFile(dir) {
  try {
    return lstatSync(join(dir, ".git")).isFile()
  } catch {
    return false
  }
}

function resolveSessionRoots(ctx, directory = null) {
  if (ctx && typeof ctx.trellisRoot === "string" && typeof ctx.codeRoot === "string") {
    return {
      codeRoot: ctx.codeRoot,
      trellisRoot: ctx.trellisRoot,
      hasLocalTrellisPath: ctx.hasLocalTrellisPath !== false,
    }
  }
  const baseDir = directory || ctx?.directory || ""
  const found = findTrellisRoots(baseDir)
  if (found) return found
  return { codeRoot: baseDir, trellisRoot: baseDir, hasLocalTrellisPath: true }
}

function libraryVariant(directory, workflowId) {
  if (!workflowId || !WORKFLOW_ID_RE.test(workflowId)) return ""
  const variantPath = join(directory, ".trellis", "workflows", `${workflowId}.md`)
  try {
    if (statSync(variantPath).isFile()) return variantPath
  } catch {
    // ENOENT etc. — missing variant file.
  }
  return ""
}

function readDeveloperField(devFile, prefix) {
  try {
    const text = readFileSync(devFile, "utf-8")
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith(prefix)) return line.slice(prefix.length).trim()
    }
  } catch {
    // Missing/unreadable .developer file.
  }
  return ""
}

// Personal override id from the gitignored .developer file (`workflow=<id>`
// line), falling back to main_worktree_root in linked worktrees. Never throws.
function developerWorkflowId(trellisRoot, codeRoot = null) {
  if (codeRoot && codeRoot !== trellisRoot) {
    const localWf = readDeveloperField(join(codeRoot, ".trellis", ".developer"), "workflow=")
    if (localWf) return localWf
  }
  const trellisWf = readDeveloperField(join(trellisRoot, ".trellis", ".developer"), "workflow=")
  if (trellisWf) return trellisWf
  const wtBase = codeRoot || trellisRoot
  if (wtBase && isGitFile(wtBase)) {
    const mainRoot = probeMainWorktreeRoot(wtBase)
    if (mainRoot) {
      const mainWf = readDeveloperField(join(mainRoot, ".trellis", ".developer"), "workflow=")
      if (mainWf) return mainWf
    }
  }
  return ""
}

// Team-shared default id from config.yaml's top-level `default_workflow:` key.
// Commented lines (starting with '#') are naturally excluded by the anchor.
// "" when unset/unreadable. Never throws.
function configDefaultWorkflowId(directory) {
  try {
    const text = readFileSync(join(directory, ".trellis", "config.yaml"), "utf-8")
    const m = text.match(DEFAULT_WORKFLOW_RE)
    if (m) return m[2]
  } catch {
    // No config.yaml / unreadable — no team default.
  }
  return ""
}

/**
 * Resolve which workflow markdown file applies for this session.
 *
 * Precedence (identical across all Trellis consumers), highest to lowest —
 * each layer resolves an id to .trellis/workflows/<id>.md and falls through
 * when unset, invalid, or naming a missing file:
 *   1. Per-task pin  — active task's task.json "workflow" (session-bound; a
 *      bad id / missing file warns once on stderr, then falls through).
 *   2. Personal      — .developer `workflow=<id>` (gitignored, per-developer).
 *   3. Team default  — config.yaml `default_workflow` (git-tracked, shared).
 *   4. Global        — .trellis/workflow.md.
 * With neither a pin nor the personal/team keys set, this is the global path.
 * Never throws.
 */
export function resolveWorkflowMd(ctx, directory, platformInput = null) {
  const { codeRoot, trellisRoot } = resolveSessionRoots(ctx, directory)
  const globalPath = join(trellisRoot, ".trellis", "workflow.md")

  // 1. Per-task pin (session-bound explicit choice).
  let workflowId = ""
  try {
    const active = ctx.getActiveTask(platformInput)
    if (active.taskPath && !active.stale) {
      const taskDir = ctx.resolveTaskDir(active.taskPath)
      if (taskDir) {
        const data = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf-8"))
        if (data && typeof data.workflow === "string") workflowId = data.workflow
      }
    }
  } catch {
    // No active task / unreadable task.json — not a selection.
    workflowId = ""
  }
  if (workflowId) {
    const pinned = libraryVariant(trellisRoot, workflowId)
    if (pinned) return pinned
    console.error(
      `Warning: active task selects workflow ${JSON.stringify(workflowId)} but .trellis/workflows/ has no matching file; using default workflow resolution`,
    )
  }

  // 2. Personal override, then 3. team default — silent on miss (defaults,
  // not an explicit per-task choice). 4. Global fallback.
  const personal = libraryVariant(trellisRoot, developerWorkflowId(trellisRoot, codeRoot))
  if (personal) return personal
  const team = libraryVariant(trellisRoot, configDefaultWorkflowId(trellisRoot))
  if (team) return team
  return globalPath
}

function repoRelativePosix(directory, targetPath) {
  const rel = relative(directory, targetPath).replace(/\\/g, "/")
  if (!rel || rel.startsWith("..")) return ".trellis/workflow.md"
  return rel
}

const FIRST_REPLY_NOTICE = `<first-reply-notice>
On the first visible assistant reply in this session, briefly acknowledge that Trellis SessionStart context loaded.
Choose the acknowledgment language in this order:
1. Use the language of the user's current request (the user message that triggered this reply).
2. If that request has no clear natural language, use an explicitly established project communication language.
3. If neither provides a language, output the language-neutral fallback exactly: \`Trellis SessionStart ✓\`.
Continue directly with the user's request after the acknowledgment.
The acknowledgment must not alter the language used for the remainder of the response.
This notice is one-shot: do not repeat it after the first visible assistant reply in this session.
</first-reply-notice>`

function hasCuratedJsonlEntry(jsonlPath) {
  try {
    const content = readFileSync(jsonlPath, "utf-8")
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      try {
        const row = JSON.parse(line)
        if (row && typeof row === "object" && typeof row.file === "string" && row.file) {
          return true
        }
      } catch {
        // Ignore malformed line
      }
    }
  } catch {
    return false
  }
  return false
}

function getTaskStatus(ctx, platformInput = null) {
  const active = ctx.getActiveTask(platformInput)
  const taskRef = active.taskPath
  if (!taskRef) {
    return (
      "Status: NO ACTIVE TASK\n" +
      "Next-Action: Classify the current turn before creating any Trellis task. " +
      "Simple conversation / small task asks only whether this turn should create a Trellis task. " +
      "Complex task asks whether task creation and planning are allowed."
    )
  }

  const taskDir = ctx.resolveTaskDir(taskRef)

  if (active.stale || !taskDir || !existsSync(taskDir)) {
    return `Status: STALE POINTER\nTask: ${taskRef}\nNext-Action: Task directory not found. Run: python3 ./.trellis/scripts/task.py finish`
  }

  let taskData = {}
  const taskJsonPath = join(taskDir, "task.json")
  if (existsSync(taskJsonPath)) {
    try {
      taskData = JSON.parse(readFileSync(taskJsonPath, "utf-8"))
    } catch {
      // Ignore parse errors
    }
  }

  const taskTitle = taskData.title || taskRef
  const taskStatus = taskData.status || "unknown"

  if (taskStatus === "completed") {
    return `Status: COMPLETED\nTask: ${taskTitle}\nNext-Action: Run /trellis:finish-work. If the working tree is dirty, return to Phase 3.4 first.`
  }

  const hasPrd = existsSync(join(taskDir, "prd.md"))
  const hasDesign = existsSync(join(taskDir, "design.md"))
  const hasImplementPlan = existsSync(join(taskDir, "implement.md"))
  const artifactNames = ["prd.md", "design.md", "implement.md", "implement.jsonl", "check.jsonl"]
  const present = artifactNames.filter(name => existsSync(join(taskDir, name)))
  if (existsSync(join(taskDir, "research"))) present.push("research/")
  const presentLine = present.length > 0 ? present.join(", ") : "(none)"
  const implementJsonl = join(taskDir, "implement.jsonl")
  const checkJsonl = join(taskDir, "check.jsonl")
  const jsonlReady =
    (!existsSync(implementJsonl) || hasCuratedJsonlEntry(implementJsonl)) &&
    (!existsSync(checkJsonl) || hasCuratedJsonlEntry(checkJsonl))

  if (taskStatus === "planning" && !hasPrd) {
    return `Status: PLANNING\nTask: ${taskTitle}\nPresent: ${presentLine}\nNext-Action: Load trellis-brainstorm and write prd.md. Stay in planning.`
  }

  if (taskStatus === "planning") {
    const missingComplex = []
    if (!hasDesign) missingComplex.push("design.md")
    if (!hasImplementPlan) missingComplex.push("implement.md")
    const nextBits = []
    if (missingComplex.length > 0) {
      nextBits.push(
        `Lightweight task can request start review with PRD-only; complex task must add ${missingComplex.join(", ")} before start`,
      )
    } else {
      nextBits.push("Planning artifacts are present; ask for review before `task.py start`")
    }
    if (!jsonlReady) {
      nextBits.push("curate `implement.jsonl` and `check.jsonl` before sub-agent mode start")
    }
    return `Status: PLANNING\nTask: ${taskTitle}\nPresent: ${presentLine}\nNext-Action: ${nextBits.join("; ")}. Do not enter implementation until the user confirms start.`
  }

  return (
    `Status: ${String(taskStatus).toUpperCase()}\nTask: ${taskTitle}\n` +
    `Present: ${presentLine}\n` +
    "Next-Action: Follow the matching per-turn workflow-state. " +
    "Implementation/check context order is jsonl entries -> `prd.md` -> `design.md if present` -> `implement.md if present`."
  )
}

function loadTrellisConfig(trellisRoot, contextKey = null, codeRoot = null) {
  const scriptPath = join(trellisRoot, ".trellis", "scripts", "get_context.py")
  if (!existsSync(scriptPath)) {
    return { isMonorepo: false, packages: {}, specScope: null, activeTaskPackage: null, defaultPackage: null }
  }
  try {
    const output = execFileSync(PYTHON_CMD, [scriptPath, "--mode", "packages", "--json"], {
      cwd: codeRoot || trellisRoot,
      timeout: 5000,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        ...(contextKey ? { TRELLIS_CONTEXT_ID: contextKey } : {}),
      },
    })
    const data = JSON.parse(output)
    if (data.mode !== "monorepo") {
      return { isMonorepo: false, packages: {}, specScope: null, activeTaskPackage: null, defaultPackage: null }
    }
    const pkgDict = {}
    for (const pkg of (data.packages || [])) {
      pkgDict[pkg.name] = pkg
    }
    return {
      isMonorepo: true,
      packages: pkgDict,
      specScope: data.specScope || null,
      activeTaskPackage: data.activeTaskPackage || null,
      defaultPackage: data.defaultPackage || null,
    }
  } catch (e) {
    debugLog("session", "loadTrellisConfig error:", e.message)
    return { isMonorepo: false, packages: {}, specScope: null, activeTaskPackage: null, defaultPackage: null }
  }
}

function checkLegacySpec(directory, config) {
  if (!config.isMonorepo || Object.keys(config.packages).length === 0) {
    return null
  }

  const specDir = join(directory, ".trellis", "spec")
  if (!existsSync(specDir)) return null

  let hasLegacy = false
  for (const name of ["backend", "frontend"]) {
    if (existsSync(join(specDir, name, "index.md"))) {
      hasLegacy = true
      break
    }
  }
  if (!hasLegacy) return null

  const pkgNames = Object.keys(config.packages).sort()
  const missing = pkgNames.filter(name => !existsSync(join(specDir, name)))

  if (missing.length === 0) return null

  if (missing.length === pkgNames.length) {
    return (
      `[!] Legacy spec structure detected: found \`spec/backend/\` or \`spec/frontend/\` ` +
      `but no package-scoped \`spec/<package>/\` directories.\n` +
      `Monorepo packages: ${pkgNames.join(", ")}\n` +
      `Please reorganize: \`spec/backend/\` -> \`spec/<package>/backend/\``
    )
  }
  return (
    `[!] Partial spec migration detected: packages ${missing.join(", ")} ` +
    `still missing \`spec/<pkg>/\` directory.\n` +
    `Please complete migration for all packages.`
  )
}

function resolveSpecScope(config) {
  if (!config.isMonorepo || Object.keys(config.packages).length === 0) {
    return null
  }

  const { specScope, activeTaskPackage, defaultPackage, packages } = config
  if (specScope == null) return null

  if (specScope === "active_task") {
    if (activeTaskPackage && activeTaskPackage in packages) return new Set([activeTaskPackage])
    if (defaultPackage && defaultPackage in packages) return new Set([defaultPackage])
    return null
  }

  if (Array.isArray(specScope)) {
    const valid = new Set()
    for (const entry of specScope) {
      if (entry in packages) {
        valid.add(entry)
      }
    }
    if (valid.size > 0) return valid
    if (activeTaskPackage && activeTaskPackage in packages) return new Set([activeTaskPackage])
    if (defaultPackage && defaultPackage in packages) return new Set([defaultPackage])
    return null
  }

  return null
}

function collectSpecIndexPaths(directory, allowedPkgs) {
  const specDir = join(directory, ".trellis", "spec")
  const paths = []

  const guidesIndex = join(specDir, "guides", "index.md")
  if (existsSync(guidesIndex)) {
    paths.push(".trellis/spec/guides/index.md")
  }

  if (!existsSync(specDir)) return paths

  try {
    const subs = readdirSync(specDir).filter(name => {
      if (name.startsWith(".") || name === "guides") return false
      try {
        return statSync(join(specDir, name)).isDirectory()
      } catch {
        return false
      }
    }).sort()

    for (const sub of subs) {
      const indexFile = join(specDir, sub, "index.md")
      if (existsSync(indexFile)) {
        paths.push(`.trellis/spec/${sub}/index.md`)
      } else {
        if (allowedPkgs !== null && !allowedPkgs.has(sub)) continue
        try {
          const nested = readdirSync(join(specDir, sub)).filter(name => {
            try {
              return statSync(join(specDir, sub, name)).isDirectory()
            } catch {
              return false
            }
          }).sort()
          for (const layer of nested) {
            const nestedIndex = join(specDir, sub, layer, "index.md")
            if (existsSync(nestedIndex)) {
              paths.push(`.trellis/spec/${sub}/${layer}/index.md`)
            }
          }
        } catch {
          // Ignore directory read errors
        }
      }
    }
  } catch {
    // Ignore spec directory read errors
  }

  return paths
}

function readDeveloper(trellisRoot, codeRoot = null) {
  const envDev = typeof process.env.TRELLIS_DEVELOPER === "string"
    ? process.env.TRELLIS_DEVELOPER.trim()
    : ""
  if (envDev) return envDev
  if (codeRoot && codeRoot !== trellisRoot) {
    const localName = readDeveloperField(join(codeRoot, ".trellis", ".developer"), "name=")
    if (localName) return localName
  }
  const trellisName = readDeveloperField(join(trellisRoot, ".trellis", ".developer"), "name=")
  if (trellisName) return trellisName
  const wtBase = codeRoot || trellisRoot
  if (wtBase && isGitFile(wtBase)) {
    const mainRoot = probeMainWorktreeRoot(wtBase)
    if (mainRoot) {
      const mainName = readDeveloperField(join(mainRoot, ".trellis", ".developer"), "name=")
      if (mainName) return mainName
    }
  }
  return "(not initialized)"
}

function runGit(directory, args) {
  try {
    return execFileSync("git", args, {
      cwd: directory,
      timeout: 3000,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim()
  } catch {
    return ""
  }
}

function rewriteSharedTrellisPaths(text, trellisRoot) {
  const prefix = trellisRoot.replace(/\\/g, "/")
  return text
    .replaceAll("./.trellis/", `${prefix}/.trellis/`)
    .replace(/^(- )\.trellis\/spec\//gm, `$1${prefix}/.trellis/spec/`)
    .replace(/^(Full guide: )\.trellis\//gm, `$1${prefix}/.trellis/`)
    .replace(/^(Current task: )\.trellis\//gm, `$1${prefix}/.trellis/`)
    .replace(/^(Journal: )\.trellis\//gm, `$1${prefix}/.trellis/`)
}

function buildCompactCurrentState(ctx, platformInput, specIndexPaths) {
  const { codeRoot, trellisRoot, hasLocalTrellisPath } = resolveSessionRoots(ctx)
  const lines = []
  const developer = readDeveloper(trellisRoot, codeRoot)
  lines.push(`Developer: ${developer}`)

  const branch = runGit(codeRoot, ["branch", "--show-current"]) || "(detached)"
  const dirtyCount = runGit(codeRoot, ["status", "--porcelain"])
    .split(/\r?\n/)
    .filter(line => line.trim()).length
  lines.push(`Git: branch ${branch}; ${dirtyCount === 0 ? "clean" : `dirty ${dirtyCount} paths`}.`)
  if (!hasLocalTrellisPath && existsSync(join(trellisRoot, ".trellis"))) {
    lines.push(
      `Worktree checkout: ${codeRoot.replace(/\\/g, "/")} | Shared Trellis root: ${trellisRoot.replace(/\\/g, "/")}/.trellis`,
    )
  }

  const active = ctx.getActiveTask(platformInput)
  if (active.taskPath) {
    const taskDir = ctx.resolveTaskDir(active.taskPath)
    let status = "unknown"
    let worktreeSuffix = ""
    if (taskDir) {
      try {
        const data = JSON.parse(readFileSync(join(taskDir, "task.json"), "utf-8"))
        status = data.status || "unknown"
        if (typeof data.worktree_path === "string" && data.worktree_path.trim()) {
          worktreeSuffix = `; worktree=${data.worktree_path.trim()}`
        }
      } catch {
        // Ignore parse errors
      }
    }
    lines.push(`Current task: ${active.taskPath}; status=${status}${worktreeSuffix}.`)
  } else {
    lines.push("Current task: none.")
  }

  const tasksDir = join(trellisRoot, ".trellis", "tasks")
  if (existsSync(tasksDir)) {
    try {
      const activeTasks = readdirSync(tasksDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name !== "archive" && existsSync(join(tasksDir, entry.name, "task.json")))
      lines.push(`Active tasks: ${activeTasks.length} total. Use \`python3 ./.trellis/scripts/task.py list --mine\` only if needed.`)
    } catch {
      // Ignore task list errors
    }
  }

  const workspaceDir = join(trellisRoot, ".trellis", "workspace", developer)
  if (developer !== "(not initialized)" && existsSync(workspaceDir)) {
    try {
      const journals = readdirSync(workspaceDir)
        .filter(name => /^journal-\d+\.md$/.test(name))
        .sort((a, b) => Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0))
      const journal = journals[journals.length - 1]
      if (journal) {
        const journalPath = join(workspaceDir, journal)
        const lineCount = readFileSync(journalPath, "utf-8").split(/\r?\n/).length
        lines.push(`Journal: .trellis/workspace/${developer}/${journal}, ${lineCount} / 2000 lines.`)
      }
    } catch {
      // Ignore journal errors
    }
  }

  if (specIndexPaths.length > 0) {
    lines.push(`Spec indexes: ${specIndexPaths.length} available.`)
  }

  return lines.join("\n")
}

function filterPlatformBlocks(content, platformName) {
  const needle = platformName.toLowerCase().replace(/[-_\s]/g, "")
  const out = []
  let inBlock = false
  let keepBlock = false
  for (const line of content.split("\n")) {
    const m = line.match(/^\[(\/?)([A-Za-z][^[\]]*)\]\s*$/)
    if (m) {
      const rawBody = m[2].trim()
      if (!rawBody.includes(":") && rawBody !== "trellis-continuation") {
        if (m[1] !== "/") {
          inBlock = true
          const names = rawBody.split(",").map(s => s.trim().toLowerCase().replace(/[-_\s]/g, ""))
          keepBlock = names.includes(needle)
        } else {
          inBlock = false
          keepBlock = false
        }
        continue
      }
    }
    if (inBlock) {
      if (keepBlock) out.push(line)
      continue
    }
    out.push(line)
  }
  return out.join("\n")
}

export function buildSessionContext(ctx, platformInput = null) {
  const { codeRoot, trellisRoot, hasLocalTrellisPath } = resolveSessionRoots(ctx)
  const directory = trellisRoot
  const contextKey = typeof ctx.getContextKey === "function"
    ? ctx.getContextKey(platformInput)
    : null

  const config = loadTrellisConfig(trellisRoot, contextKey, codeRoot)
  const allowedPkgs = resolveSpecScope(config)
  const paths = collectSpecIndexPaths(directory, allowedPkgs)

  const parts = []

  parts.push(`<session-context>
Trellis compact SessionStart context. Use it to orient the session; load details on demand.
</session-context>`)
  parts.push(FIRST_REPLY_NOTICE)

  const legacyWarning = checkLegacySpec(directory, config)
  if (legacyWarning) {
    parts.push(`<migration-warning>\n${legacyWarning}\n</migration-warning>`)
  }

  parts.push("<current-state>")
  parts.push(buildCompactCurrentState(ctx, platformInput, paths))
  parts.push("</current-state>")

  const workflowPath = resolveWorkflowMd(ctx, directory, platformInput)
  const guideRel = repoRelativePosix(directory, workflowPath)
  const workflowContent = typeof ctx.readFile === "function"
    ? ctx.readFile(workflowPath)
    : ctx.readProjectFile(guideRel)
  if (workflowContent) {
    const rawLines = workflowContent.split("\n")
    // Strip optional leading YAML frontmatter (`--- ... ---`)
    let bodyStart = 0
    if (rawLines.length > 0 && rawLines[0].trim() === "---") {
      for (let i = 1; i < rawLines.length; i++) {
        if (rawLines[i].trim() === "---") {
          bodyStart = i + 1
          break
        }
      }
    }
    const allLines = bodyStart > 0 ? rawLines.slice(bodyStart) : rawLines
    const overviewLines = [
      "# Development Workflow - Session Summary",
      `Full guide: ${guideRel}. Step detail: \`python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y>\`.`,
      "",
    ]

    let rangeStart = -1
    let rangeEnd = allLines.length
    let inFence = false
    let fenceChar = ""
    let fenceLen = 0
    for (let i = 0; i < allLines.length; i++) {
      const stripped = allLines[i].trim()
      const fenceMatch = stripped.match(/^(`{3,}|~{3,})/)
      if (fenceMatch) {
        const marker = fenceMatch[1]
        if (!inFence) {
          inFence = true
          fenceChar = marker[0]
          fenceLen = marker.length
        } else if (
          marker[0] === fenceChar &&
          marker.length >= fenceLen &&
          !stripped.slice(marker.length).trim()
        ) {
          inFence = false
          fenceChar = ""
          fenceLen = 0
        }
        continue
      }
      if (inFence) continue
      if (rangeStart === -1 && stripped === "## Phase Index") {
        rangeStart = i
      } else if (rangeStart !== -1 && stripped.startsWith("## ")) {
        rangeEnd = i
        break
      }
    }
    if (rangeStart !== -1) {
      const strippedRaw = allLines
        .slice(rangeStart, rangeEnd)
        .join("\n")
        .replace(/\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n[\s\S]*?\n\s*\[\/workflow-state:\1\]\n?/g, "")
        // Keep in parity with common/workflow_phase.py and Python session-start hooks.
        .replace(/\[trellis-continuation\]\s*\n(?:[\s\S]*?\n)?\s*\[\/trellis-continuation\]\r?\n?/g, "")
        .replace(/<!--[\s\S]*?-->/g, "")
      const strippedStateBlocks = filterPlatformBlocks(strippedRaw, "OpenCode")
        .replace(/^\[(?!\/?workflow-state:)\/?[^\]\n]+\]\s*\n?/gm, "")
        .replace(/\n{3,}/g, "\n\n")
      overviewLines.push(strippedStateBlocks.trimEnd())
    }

    parts.push("<trellis-workflow>")
    parts.push(overviewLines.join("\n").trimEnd())
    parts.push("</trellis-workflow>")
  }

  parts.push("<guidelines>")
  parts.push(
    "Task context order for implementation/check: jsonl entries -> `prd.md` -> " +
    "`design.md if present` -> `implement.md if present`. Missing optional artifacts " +
    "are skipped for lightweight tasks.\n"
  )

  if (paths.length > 0) {
    parts.push("## Available indexes (read on demand)")
    for (const p of paths) {
      parts.push(`- ${p}`)
    }
    parts.push("")
  }

  parts.push(
    "Discover more via: " +
    "`python3 ./.trellis/scripts/get_context.py --mode packages`"
  )
  parts.push("</guidelines>")

  const taskStatus = getTaskStatus(ctx, platformInput)
  parts.push(`<task-status>\n${taskStatus}\n</task-status>`)

  parts.push(`<ready>
Context loaded. Follow <task-status>. Load workflow/spec/task details only when needed.
</ready>`)

  const joined = parts.join("\n\n")
  if (!hasLocalTrellisPath && existsSync(join(trellisRoot, ".trellis"))) {
    return rewriteSharedTrellisPaths(joined, trellisRoot)
  }
  return joined
}

function getTrellisMetadata(metadata) {
  if (!metadata || typeof metadata !== "object") {
    return {}
  }

  const trellis = metadata.trellis
  if (!trellis || typeof trellis !== "object") {
    return {}
  }

  return trellis
}

function markPartAsSessionStart(part) {
  const metadata = part.metadata && typeof part.metadata === "object"
    ? part.metadata
    : {}
  part.metadata = {
    ...metadata,
    trellis: {
      ...getTrellisMetadata(metadata),
      sessionStart: true,
    },
  }
}

function hasSessionStartMarker(part) {
  if (!part || part.type !== "text" || typeof part.text !== "string") {
    return false
  }

  return getTrellisMetadata(part.metadata).sessionStart === true
}

export function hasInjectedTrellisContext(messages) {
  if (!Array.isArray(messages)) {
    return false
  }

  return messages.some(message => {
    if (!message?.info || message.info.role !== "user" || !Array.isArray(message.parts)) {
      return false
    }

    return message.parts.some(hasSessionStartMarker)
  })
}

export async function hasPersistedInjectedContext(client, directory, sessionID) {
  try {
    const response = await client.session.messages({
      path: { id: sessionID },
      query: { directory },
      throwOnError: true,
    })
    return hasInjectedTrellisContext(response.data || [])
  } catch (error) {
    debugLog(
      "session",
      "Failed to read session history for dedupe:",
      error instanceof Error ? error.message : String(error),
    )
    return false
  }
}

export function markContextInjected(part) {
  markPartAsSessionStart(part)
}
