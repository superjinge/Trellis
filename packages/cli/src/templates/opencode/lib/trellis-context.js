/**
 * Trellis Context Manager
 *
 * Utility class for OpenCode plugins providing file reading,
 * JSONL parsing, and context building capabilities.
 */

import { existsSync, lstatSync, readFileSync, appendFileSync, readdirSync, realpathSync, statSync } from "fs"
import { dirname, isAbsolute, join, relative, resolve } from "path"
import { homedir, platform } from "os"
import { execFileSync, execSync } from "child_process"
import { createHash } from "crypto"
import { Buffer, isUtf8 } from "buffer"
import process from "process"

const PYTHON_CMD = platform() === "win32" ? "python" : "python3"
// Debug logging
const DEBUG_LOG = "/tmp/trellis-plugin-debug.log"

function debugLog(prefix, ...args) {
  const timestamp = new Date().toISOString()
  const msg = `[${timestamp}] [${prefix}] ${args.map(a => typeof a === "object" ? JSON.stringify(a) : a).join(" ")}\n`
  try {
    appendFileSync(DEBUG_LOG, msg)
  } catch {
    // ignore
  }
}

function stringValue(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function sanitizeKey(raw) {
  const safe = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "")
  return safe ? safe.slice(0, 160) : ""
}

function hashValue(raw) {
  return createHash("sha256").update(raw).digest("hex").slice(0, 24)
}

function lookupString(data, keys) {
  if (!data || typeof data !== "object") return null
  for (const key of keys) {
    const value = stringValue(data[key])
    if (value) return value
  }
  for (const nestedKey of ["input", "properties", "event", "hook_input", "hookInput"]) {
    const nested = data[nestedKey]
    if (nested && typeof nested === "object") {
      const value = lookupString(nested, keys)
      if (value) return value
    }
  }
  return null
}

function buildContextKey(platformName, kind, value) {
  if (kind === "transcript") {
    return `${platformName}_transcript_${hashValue(value)}`
  }
  const safeValue = sanitizeKey(value)
  return safeValue ? `${platformName}_${safeValue}` : `${platformName}_${hashValue(value)}`
}

// Matches `trellis-implement`, `trellis-check`, `trellis-research` exactly.
// Used by chat.message plugins to skip injection inside Trellis sub-agent turns.
const TRELLIS_SUBAGENT_RE = /^trellis-(implement|check|research)$/

/**
 * Return true when the OpenCode `chat.message` input represents a Trellis
 * sub-agent turn. `input.agent` is set by OpenCode when a Task tool spawns a
 * child session with a custom agent (see `packages/opencode/src/tool/task.ts`).
 */
export function isTrellisSubagent(input) {
  if (!input || typeof input !== "object") return false
  const agent = typeof input.agent === "string" ? input.agent.trim() : ""
  return TRELLIS_SUBAGENT_RE.test(agent)
}

// ============================================================
// Context Injection Limits (issue #441)
//
// Notice text and behavior mirrored byte-for-byte from the shared-hooks
// Python sub-agent context injection hook and the Pi extension. Changing
// wording here requires changing it there too.
// ============================================================

const DEFAULT_CONTEXT_INJECTION_LIMITS = {
  max_file_bytes: 32768,
  max_artifact_bytes: 65536,
  max_total_bytes: 131072,
}

/**
 * Truncate `buf` to at most `cap` bytes without splitting a UTF-8
 * multi-byte sequence. `cap <= 0` means "no limit".
 */
function truncateUtf8(buf, cap) {
  if (cap <= 0 || buf.length <= cap) return buf
  let i = cap
  // Back off over continuation bytes (10xxxxxx) to find the lead byte.
  while (i > 0 && (buf[i - 1] & 0xc0) === 0x80) i--
  if (i === 0) return Buffer.alloc(0)
  const lead = buf[i - 1]
  if (lead & 0x80) {
    let seqLen = 1
    if ((lead & 0xe0) === 0xc0) seqLen = 2
    else if ((lead & 0xf0) === 0xe0) seqLen = 3
    else if ((lead & 0xf8) === 0xf0) seqLen = 4
    // Keep all `cap` bytes if the multi-byte sequence completes cleanly;
    // otherwise drop the incomplete sequence (lead byte + continuation bytes).
    if (i - 1 + seqLen <= cap) return buf.subarray(0, cap)
    return buf.subarray(0, i - 1)
  }
  return buf.subarray(0, i)
}

function stripInlineComment(value) {
  let inQuote = null
  for (let idx = 0; idx < value.length; idx++) {
    const ch = value[idx]
    if (inQuote) {
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === "#" && (idx === 0 || /\s/.test(value[idx - 1]))) {
      return value.slice(0, idx)
    }
  }
  return value
}

function unquoteYaml(s) {
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1)
  }
  return s
}

/**
 * Line-based parser for ONLY the `context_injection:` block of
 * `.trellis/config.yaml`. Not a general YAML parser — mirrors
 * `common.config.get_context_injection_limits()` semantics for this
 * section only (missing keys keep the default; invalid/negative values
 * fall back to the default for that key with a debugLog warning).
 */
function readContextInjectionLimits(repoRoot) {
  const limits = { ...DEFAULT_CONTEXT_INJECTION_LIMITS }
  let text = null
  try {
    text = readFileSync(join(repoRoot, ".trellis", "config.yaml"), "utf-8")
  } catch {
    return limits
  }
  if (!text) return limits

  let inSection = false
  let sectionIndent = -1
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!inSection) {
      if (/^context_injection\s*:\s*(#.*)?$/.test(trimmed)) {
        inSection = true
        sectionIndent = rawLine.length - rawLine.trimStart().length
      }
      continue
    }
    if (!trimmed || trimmed.startsWith("#")) continue
    const indent = rawLine.length - rawLine.trimStart().length
    if (indent <= sectionIndent) break
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    if (!(key in limits)) continue
    const raw = unquoteYaml(stripInlineComment(m[2]).trim()).trim()
    if (!/^-?\d+$/.test(raw) || parseInt(raw, 10) < 0) {
      // invalid/negative -> keep default (Python warns on stderr)
      debugLog("context", `invalid context_injection.${key} value: ${raw}; using default ${limits[key]}`)
      continue
    }
    limits[key] = parseInt(raw, 10)
  }
  return limits
}

/** Tracks the running total of bytes emitted into the sub-agent context. */
class ContextBudget {
  constructor(maxTotalBytes) {
    this.maxTotalBytes = maxTotalBytes
    this.used = 0
  }

  hasRoom(size) {
    if (this.maxTotalBytes <= 0) return true
    return this.used + size <= this.maxTotalBytes
  }

  add(size) {
    this.used += size
  }
}

function truncateNotice(path, cap) {
  return `\n[Trellis: truncated at ${cap} bytes — read ${path} for the full content]`
}

function isBinaryContent(data) {
  return data.includes(0) || !isUtf8(data)
}

function binaryNotice(path, size, reason) {
  return `[Trellis: not inlined (binary file) — ${path} (${size} bytes): ${reason}]`
}

function indexNotice(path, size, reason) {
  return `[Trellis: not inlined (total context limit reached) — ${path} (${size} bytes): ${reason}]`
}

/**
 * Return an inlined `=== header ===` block, or degrade to an index
 * notice once the total context budget is exhausted.
 */
function budgetedBlock(budget, header, plainPath, content, reason, sizeForIndex) {
  const block = `=== ${header} ===\n${content}`
  const blockBytes = Buffer.byteLength(block, "utf-8")
  if (!budget.hasRoom(blockBytes)) {
    const notice = indexNotice(plainPath, sizeForIndex, reason)
    budget.add(Buffer.byteLength(notice, "utf-8"))
    return notice
  }
  budget.add(blockBytes)
  return block
}

const STANDARD_GLOBAL_SKILL_REL_PATHS = [
  [".gemini", "config", "skills"],
  [".gemini", "antigravity", "skills"],
  [".claude", "skills"],
  [".cursor", "skills"],
  [".agents", "skills"],
  [".codex", "skills"],
  [".pi", "agent", "skills"],
  [".config", "opencode", "skills"],
  ["Library", "Application Support", "com.ai-toolbox", "skills"],
  [".config", "com.ai-toolbox", "skills"],
  [".local", "share", "com.ai-toolbox", "skills"],
]

function expandUserPath(rawPath) {
  if (rawPath === "~") return homedir()
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homedir(), rawPath.slice(2))
  }
  return rawPath
}

function readTrustedContextDirs(trellisRoot) {
  let text = null
  try {
    text = readFileSync(join(trellisRoot, ".trellis", "config.yaml"), "utf-8")
  } catch {
    return []
  }
  if (!text) return []
  const dirs = []
  let inSection = false
  let inList = false
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd()
    const stripped = trimmed.trim()
    if (!stripped || stripped.startsWith("#")) continue
    if (!rawLine.startsWith(" ")) {
      inSection = /^(?:channel|context_injection)\s*:\s*(?:#.*)?$/.test(stripped)
      inList = false
      continue
    }
    if (!inSection) continue
    if (inList) {
      const item = trimmed.match(/^\s+-\s+(.+)$/)
      if (item) {
        const val = unquoteYaml(stripInlineComment(item[1]).trim()).trim()
        if (val) dirs.push(val)
        continue
      }
      inList = false
    }
    if (/^\s+trusted_context_dirs\s*:\s*(?:#.*)?$/.test(trimmed)) {
      inList = true
    }
  }
  return dirs
}

function resolveAllowedContextRoots(trellisRoot, codeRoot = null) {
  const roots = []
  const seen = new Set()
  const addReal = cand => {
    try {
      const real = realpathSync(cand)
      if (!seen.has(real)) {
        seen.add(real)
        roots.push(real)
      }
    } catch {
      const resolved = resolve(cand)
      if (!seen.has(resolved)) {
        seen.add(resolved)
        roots.push(resolved)
      }
    }
  }
  addReal(trellisRoot)
  addReal(join(trellisRoot, ".trellis"))
  for (const sub of ["tasks", "workspace"]) {
    const subPath = join(trellisRoot, ".trellis", sub)
    try {
      if (lstatSync(subPath).isSymbolicLink()) addReal(subPath)
    } catch {
      // ignore
    }
  }
  if (codeRoot) addReal(codeRoot)
  for (const entry of readTrustedContextDirs(trellisRoot)) {
    const expanded = expandUserPath(entry)
    addReal(isAbsolute(expanded) ? expanded : resolve(trellisRoot, expanded))
  }
  const home = homedir()
  for (const parts of STANDARD_GLOBAL_SKILL_REL_PATHS) {
    addReal(join(home, ...parts))
  }
  const appData = process.env.APPDATA?.trim()
  if (appData) addReal(join(appData, "com.ai-toolbox", "skills"))
  return roots
}

function isRealPathInAllowedRoots(targetReal, allowedRoots) {
  for (const baseReal of allowedRoots) {
    const rel = relative(baseReal, targetReal)
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
      return true
    }
  }
  return false
}

const PROJECT_SKILL_REL_DIRS = [
  [".agents", "skills"],
  [".claude", "skills"],
  [".cursor", "skills"],
  [".opencode", "skills"],
  [".codex", "skills"],
  [".gemini", "skills"],
  [".agent", "skills"],
]

/**
 * Discover `<skillName>/SKILL.md` across project skill dirs, configured
 * `trusted_context_dirs`, and standard global skill roots, enforcing realpath
 * containment within allowed context roots.
 */
function discoverSkillPath(trellisRoot, codeRoot = null, skillName = "code-review-expert") {
  if (
    typeof skillName !== "string" ||
    !skillName ||
    skillName.includes("/") ||
    skillName.includes("\\") ||
    skillName === "." ||
    skillName === ".."
  ) {
    return null
  }

  const allowedRoots = resolveAllowedContextRoots(trellisRoot, codeRoot)
  const candidates = []

  const projectBases = []
  if (codeRoot) projectBases.push(codeRoot)
  if (trellisRoot) {
    let same = false
    try {
      same = Boolean(codeRoot) && realpathSync(codeRoot) === realpathSync(trellisRoot)
    } catch {
      same = codeRoot === trellisRoot
    }
    if (!same) projectBases.push(trellisRoot)
  }
  for (const base of projectBases) {
    for (const parts of PROJECT_SKILL_REL_DIRS) {
      candidates.push(join(base, ...parts, skillName, "SKILL.md"))
    }
  }

  if (trellisRoot) {
    for (const entry of readTrustedContextDirs(trellisRoot)) {
      const expanded = expandUserPath(entry)
      const baseDir = isAbsolute(expanded) ? expanded : resolve(trellisRoot, expanded)
      candidates.push(join(baseDir, skillName, "SKILL.md"))
      candidates.push(join(baseDir, "skills", skillName, "SKILL.md"))
    }
  }

  const home = homedir()
  for (const parts of STANDARD_GLOBAL_SKILL_REL_PATHS) {
    candidates.push(join(home, ...parts, skillName, "SKILL.md"))
  }
  const appData = process.env.APPDATA?.trim()
  if (appData) {
    candidates.push(join(appData, "com.ai-toolbox", "skills", skillName, "SKILL.md"))
  }

  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue
      const targetReal = realpathSync(candidate)
      if (isRealPathInAllowedRoots(targetReal, allowedRoots)) {
        return candidate
      }
    } catch {
      // missing or unresolvable candidate
    }
  }
  return null
}

/** Read raw file bytes, return null if file doesn't exist or escapes allowed roots. */
function readFileBytes(basePath, filePath, allowedRoots = null) {
  const expanded = expandUserPath(filePath)
  const fullPath = isAbsolute(expanded) ? expanded : join(basePath, expanded)
  const roots = allowedRoots ?? resolveAllowedContextRoots(basePath)
  try {
    const fullReal = realpathSync(fullPath)
    if (!isRealPathInAllowedRoots(fullReal, roots)) return null
    if (!statSync(fullPath).isFile()) return null
  } catch {
    return null
  }
  try {
    return readFileSync(fullPath)
  } catch {
    return null
  }
}

/** Read a JSONL-referenced file, apply the per-file cap, then budget it. */
function materializeFile(basePath, filePath, reason, limits, budget, allowedRoots = null) {
  const data = readFileBytes(basePath, filePath, allowedRoots)
  if (data === null) return null

  const size = data.length
  if (isBinaryContent(data)) {
    const notice = binaryNotice(filePath, size, reason)
    budget.add(Buffer.byteLength(notice, "utf-8"))
    return notice
  }
  const cap = limits.max_file_bytes
  const truncated = truncateUtf8(data, cap)
  let content = truncated.toString("utf-8")
  if (truncated.length < size) content += truncateNotice(filePath, cap)

  return budgetedBlock(budget, filePath, filePath, content, reason, size)
}

/**
 * Read all .md files in a directory, applying the same per-file and
 * total caps as a single-file JSONL entry.
 */
function materializeDirectory(
  basePath,
  dirPath,
  reason,
  limits,
  budget,
  maxFiles = 20,
  allowedRoots = null,
) {
  const blocks = []
  const expanded = expandUserPath(dirPath)
  const fullPath = isAbsolute(expanded) ? expanded : join(basePath, expanded)
  const roots = allowedRoots ?? resolveAllowedContextRoots(basePath)

  let files
  try {
    const fullReal = realpathSync(fullPath)
    if (!isRealPathInAllowedRoots(fullReal, roots)) return blocks
    if (!statSync(fullPath).isDirectory()) return blocks
    files = readdirSync(fullPath)
      .filter(f => f.endsWith(".md") && statSync(join(fullPath, f)).isFile())
      .sort()
  } catch {
    return blocks
  }

  for (const filename of files.slice(0, maxFiles)) {
    const relativePath = join(dirPath, filename)
    const block = materializeFile(basePath, relativePath, reason, limits, budget, roots)
    if (block) blocks.push(block)
  }
  return blocks
}

/**
 * Read a task artifact (prd/design/implement.md), apply the per-artifact
 * cap, then budget it.
 */
function materializeArtifact(basePath, filePath, headerLabel, reason, limits, budget, allowedRoots = null) {
  const data = readFileBytes(basePath, filePath, allowedRoots)
  if (data === null) return null

  const size = data.length
  const cap = limits.max_artifact_bytes
  const truncated = truncateUtf8(data, cap)
  let content = truncated.toString("utf-8")
  if (truncated.length < size) content += truncateNotice(filePath, cap)

  return budgetedBlock(budget, headerLabel, filePath, content, reason, size)
}

const _mainWorktreeCache = new Map()

function isGitFile(dir) {
  try {
    return lstatSync(join(dir, ".git")).isFile()
  } catch {
    return false
  }
}

const TRELLIS_PROJECT_MARKERS = new Set([
  "workflow.md",
  "workflows",
  "scripts",
  "tasks",
  "spec",
  "config.yaml",
  "workspace",
  ".developer",
  ".version",
  ".template-hashes.json",
  ".runtime",
])
const TRELLIS_GLOBAL_ONLY_ENTRIES = new Set(["channels", "spec-inject", ".DS_Store"])

export function isUsableTrellisDir(dir) {
  const marker = join(dir, ".trellis")
  try {
    if (!existsSync(marker) || !statSync(marker).isDirectory()) return false
    const entries = readdirSync(marker)
    let isHome = false
    try {
      isHome = realpathSync(dir) === realpathSync(homedir())
    } catch {
      isHome = resolve(dir) === resolve(homedir())
    }
    if (isHome) {
      return entries.some((name) => TRELLIS_PROJECT_MARKERS.has(name))
    }
    const nonDs = entries.filter((name) => name !== ".DS_Store")
    if (isGitFile(dir)) {
      return nonDs.length > 0 && !nonDs.every((name) => TRELLIS_GLOBAL_ONLY_ENTRIES.has(name))
    }
    if (nonDs.length > 0 && nonDs.every((name) => TRELLIS_GLOBAL_ONLY_ENTRIES.has(name))) {
      return false
    }
    return true
  } catch {
    return false
  }
}

export function probeMainWorktreeRoot(dir) {
  const key = resolve(dir)
  if (_mainWorktreeCache.has(key)) return _mainWorktreeCache.get(key)
  let resolvedMain = null
  try {
    const listing = execFileSync(
      "git",
      ["-c", "i18n.logOutputEncoding=UTF-8", "worktree", "list", "--porcelain"],
      { cwd: key, timeout: 2000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    )
    const toplevel = execFileSync(
      "git",
      ["-c", "i18n.logOutputEncoding=UTF-8", "rev-parse", "--show-toplevel"],
      { cwd: key, timeout: 2000, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    )
    const lines = listing.split(/\r?\n/)
    if (lines.length > 0 && lines[0].startsWith("worktree ")) {
      let isBare = false
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i].trim()
        if (!line) break
        if (line === "bare") {
          isBare = true
          break
        }
      }
      if (!isBare) {
        const mainCandidate = realpathSync(lines[0].slice("worktree ".length).trim())
        const curTop = realpathSync(toplevel.trim())
        if (mainCandidate !== curTop) resolvedMain = mainCandidate
      }
    }
  } catch {
    resolvedMain = null
  }
  _mainWorktreeCache.set(key, resolvedMain)
  return resolvedMain
}

export function findTrellisRoots(startDir) {
  if (typeof startDir !== "string" || !startDir.trim()) return null
  let cur = resolve(startDir)
  while (true) {
    if (isUsableTrellisDir(cur)) {
      return { codeRoot: cur, trellisRoot: cur, hasLocalTrellisPath: true }
    }
    if (isGitFile(cur)) {
      const mainRoot = probeMainWorktreeRoot(cur)
      if (mainRoot && isUsableTrellisDir(mainRoot)) {
        return { codeRoot: cur, trellisRoot: mainRoot, hasLocalTrellisPath: false }
      }
    }
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

/**
 * Trellis Context Manager
 */
export class TrellisContext {
  constructor(directory) {
    const roots = findTrellisRoots(directory)
    this.codeRoot = roots ? roots.codeRoot : directory
    this.trellisRoot = roots ? roots.trellisRoot : directory
    this.hasLocalTrellisPath = roots ? roots.hasLocalTrellisPath : isUsableTrellisDir(directory)
    this.directory = this.trellisRoot
    debugLog("context", "TrellisContext initialized", {
      directory,
      codeRoot: this.codeRoot,
      trellisRoot: this.trellisRoot,
    })
  }

  // ============================================================
  // Trellis Project Detection
  // ============================================================

  isTrellisProject() {
    return isUsableTrellisDir(this.trellisRoot)
  }

  // OpenCode exports no session identity into the environment: no OPENCODE_*
  // name in the 1.17.18 binary or the 1.18.13 source carries one. The plugin
  // hook input is the only source, and the `export TRELLIS_CONTEXT_ID=` prefix
  // this plugin adds to Bash commands is the only way that identity reaches a
  // child process. TRELLIS_CONTEXT_ID is honored here so a nested Trellis run
  // inherits its parent's key; do not add platform-native env names next to it
  // without evidence a vendor sets them.
  getContextKey(platformInput = null) {
    const override = stringValue(process.env.TRELLIS_CONTEXT_ID)
    if (override) {
      return sanitizeKey(override) || hashValue(override)
    }

    const input = platformInput && typeof platformInput === "object" ? platformInput : null
    if (!input) return null

    const sessionID = lookupString(input, ["session_id", "sessionId", "sessionID"])
    if (sessionID) return buildContextKey("opencode", "session", sessionID)

    const conversationID = lookupString(input, ["conversation_id", "conversationId", "conversationID"])
    if (conversationID) return buildContextKey("opencode", "conversation", conversationID)

    const transcriptPath = lookupString(input, ["transcript_path", "transcriptPath", "transcript"])
    if (transcriptPath) return buildContextKey("opencode", "transcript", transcriptPath)

    return null
  }

  readContext(contextKey) {
    try {
      const contextPath = join(this.directory, ".trellis", ".runtime", "sessions", `${contextKey}.json`)
      if (!existsSync(contextPath)) return null
      return JSON.parse(readFileSync(contextPath, "utf-8"))
    } catch {
      return null
    }
  }

  /**
   * Get active task from session runtime context.
   *
   * Resolution order (mirrors Python `active_task.resolve_active_task`):
   *   1. Lookup the runtime file for the input-derived context key.
   *   2. If that misses and exactly one session runtime file exists locally,
   *      use it (`_resolveSingleSessionFallback`). Refuses to guess when 0 or
   *      ≥2 files exist so multi-window isolation holds.
   */
  getActiveTask(platformInput = null) {
    const contextKey = this.getContextKey(platformInput)
    if (contextKey) {
      const context = this.readContext(contextKey)
      const taskRef = this.normalizeTaskRef(context?.current_task || "")
      if (taskRef) {
        const taskDir = this.resolveTaskDir(taskRef)
        return {
          taskPath: taskRef,
          source: `session:${contextKey}`,
          stale: !taskDir || !existsSync(taskDir),
        }
      }
    }

    const fallback = this._resolveSingleSessionFallback()
    if (fallback) {
      return fallback
    }

    return { taskPath: null, source: "none", stale: false }
  }

  _normalizeRoot(dirPath) {
    if (!dirPath) return ""
    const expanded = expandUserPath(String(dirPath).trim())
    const resolved = isAbsolute(expanded) ? expanded : resolve(this.trellisRoot, expanded)
    try {
      return realpathSync(resolved)
    } catch {
      return resolve(resolved)
    }
  }

  _taskWorktreeMatchesCodeRoot(taskRef, callerCodeRoot) {
    const taskDir = this.resolveTaskDir(taskRef)
    if (!taskDir || !existsSync(taskDir)) return false
    const taskJsonPath = join(taskDir, "task.json")
    if (!existsSync(taskJsonPath)) return false
    let taskData
    try {
      taskData = JSON.parse(readFileSync(taskJsonPath, "utf-8"))
    } catch {
      return false
    }
    const wtRaw = stringValue(taskData?.worktree_path)
    if (!wtRaw) return false
    return this._normalizeRoot(wtRaw) === callerCodeRoot
  }

  /**
   * Mirror of Python `_resolve_single_session_fallback`. Returns the task
   * pointed at by the sole session runtime file when exactly one exists,
   * else null. Guards against cross-worktree task hijack when `code_root`
   * differs unless the task explicitly binds `worktree_path` to `this.codeRoot`.
   */
  _resolveSingleSessionFallback() {
    const sessionsDir = join(this.directory, ".trellis", ".runtime", "sessions")
    if (!existsSync(sessionsDir)) return null

    let files
    try {
      files = readdirSync(sessionsDir)
        .filter(name => name.endsWith(".json"))
        .sort()
    } catch {
      return null
    }
    if (files.length !== 1) return null

    const sessionFile = join(sessionsDir, files[0])
    let context
    try {
      context = JSON.parse(readFileSync(sessionFile, "utf-8"))
    } catch {
      return null
    }
    const taskRef = this.normalizeTaskRef(context?.current_task || "")
    if (!taskRef) return null

    const callerCodeRoot = this._normalizeRoot(this.codeRoot || this.trellisRoot)
    const savedCodeRoot = this._normalizeRoot(
      stringValue(context?.code_root) || this.trellisRoot
    )
    if (
      savedCodeRoot !== callerCodeRoot &&
      !this._taskWorktreeMatchesCodeRoot(taskRef, callerCodeRoot)
    ) {
      return null
    }

    const taskDir = this.resolveTaskDir(taskRef)
    const fallbackKey = files[0].replace(/\.json$/, "")
    return {
      taskPath: taskRef,
      source: `session-fallback:${fallbackKey}`,
      stale: !taskDir || !existsSync(taskDir),
    }
  }

  getCurrentTask(platformInput = null) {
    return this.getActiveTask(platformInput).taskPath
  }

  normalizeTaskRef(taskRef) {
    if (!taskRef) {
      return ""
    }

    if (isAbsolute(taskRef)) {
      return taskRef.trim()
    }

    let normalized = taskRef.trim().replace(/\\/g, "/")
    while (normalized.startsWith("./")) {
      normalized = normalized.slice(2)
    }

    if (normalized.startsWith("tasks/")) {
      return `.trellis/${normalized}`
    }

    return normalized
  }

  /**
   * Return `candidate` when it lands inside the project, else null.
   *
   * A task ref is not always something the user typed. `task.py` now refuses
   * to store one that leaves the project, but a session file written before
   * that fix can still hold one, and `trellis update` does not rewrite session
   * files — so a poisoned pointer outlives the upgrade that closed the writer.
   * Both sides are resolved so a task directory symlinked outside is refused
   * too, but the original `candidate` is returned on success: callers build
   * paths relative to `this.directory`, and handing them a realpath would break
   * that whenever the project itself sits behind a symlink.
   */
  containInProject(candidate) {
    try {
      const candidateReal = realpathSync(candidate)
      const bases = [realpathSync(this.trellisRoot)]
      try {
        bases.push(realpathSync(join(this.trellisRoot, ".trellis")))
      } catch {
        // Ignore missing .trellis symlink
      }
      for (const baseReal of bases) {
        const rel = relative(baseReal, candidateReal)
        if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
          return candidate
        }
      }
      return null
    } catch {
      return null
    }
  }

  resolveTaskDir(taskRef) {
    const normalized = this.normalizeTaskRef(taskRef)
    if (!normalized) {
      return null
    }

    const candidate = isAbsolute(normalized)
      ? normalized
      : normalized.startsWith(".trellis/")
        ? join(this.directory, normalized)
        : join(this.directory, ".trellis", "tasks", normalized)

    return this.containInProject(candidate)
  }

  // ============================================================
  // File Reading Utilities
  // ============================================================

  readFile(filePath) {
    try {
      if (existsSync(filePath)) {
        return readFileSync(filePath, "utf-8")
      }
    } catch {
      // Ignore read errors
    }
    return null
  }

  readProjectFile(relativePath) {
    const norm = String(relativePath || "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
    const isTrellisEntry = norm === ".trellis" || norm.startsWith(".trellis/")
    if (!isTrellisEntry && this.codeRoot !== this.trellisRoot) {
      const codeCandidate = join(this.codeRoot, relativePath)
      if (existsSync(codeCandidate)) return this.readFile(codeCandidate)
    }
    return this.readFile(join(this.trellisRoot, relativePath))
  }

  runScript(scriptPath, cwd = null, contextKey = null) {
    try {
      const result = execSync(`${PYTHON_CMD} "${scriptPath}"`, {
        cwd: cwd || this.codeRoot || this.directory,
        timeout: 10000,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(contextKey ? { TRELLIS_CONTEXT_ID: contextKey } : {}),
        },
      })
      return result || ""
    } catch {
      return ""
    }
  }

  // ============================================================
  // JSONL Reading
  // ============================================================

  /**
   * Read a JSONL file and materialize referenced files/directories into
   * context blocks, applying per-file caps and the shared total budget
   * (issue #441). Mirrors Python `_materialize_jsonl_entries`.
   * Supports:
   *   {"file": "path/to/file.md", "reason": "..."}
   *   {"file": "path/to/dir/", "type": "directory", "reason": "..."}
   *
   * Missing referenced files are skipped silently (Python `_materialize_file`
   * returns None for them).
   */
  readJsonlWithFiles(jsonlPath, limits, budget) {
    const blocks = []
    const content = this.readFile(jsonlPath)
    if (!content) return blocks
    const allowedRoots = resolveAllowedContextRoots(this.trellisRoot, this.codeRoot)

    for (const line of content.split("\n")) {
      if (!line.trim()) continue
      try {
        const item = JSON.parse(line)
        const file = item.file || item.path
        const entryType = item.type || "file"
        const reason = item.reason || "-"

        if (!file) continue

        const expanded = expandUserPath(String(file))
        const norm = String(file).replace(/\\/g, "/").replace(/^(?:\.\/)+/, "")
        const isTrellisEntry = norm === ".trellis" || norm.startsWith(".trellis/")
        const entryBase =
          !isAbsolute(expanded) &&
          !isTrellisEntry &&
          this.codeRoot !== this.trellisRoot &&
          existsSync(join(this.codeRoot, expanded))
            ? this.codeRoot
            : this.trellisRoot

        if (entryType === "directory") {
          blocks.push(...materializeDirectory(entryBase, file, reason, limits, budget, 20, allowedRoots))
        } else {
          const block = materializeFile(entryBase, file, reason, limits, budget, allowedRoots)
          if (block) blocks.push(block)
        }
      } catch {
        // Ignore parse errors for individual lines
      }
    }
    return blocks
  }

  buildContextFromEntries(blocks) {
    return blocks.join("\n\n")
  }

  discoverSkillPath(skillName = "code-review-expert") {
    return discoverSkillPath(this.trellisRoot, this.codeRoot, skillName)
  }
}

// ============================================================
// Context Collector (for session deduplication)
// ============================================================

class ContextCollector {
  constructor() {
    this.processed = new Set()
  }

  markProcessed(sessionID) {
    this.processed.add(sessionID)
  }

  isProcessed(sessionID) {
    return this.processed.has(sessionID)
  }

  clear(sessionID) {
    this.processed.delete(sessionID)
  }
}

// Singleton instance
export const contextCollector = new ContextCollector()

// Export debug log for plugins
export { debugLog }

// Context injection limits (issue #441) — exported for plugins and tests
export {
  DEFAULT_CONTEXT_INJECTION_LIMITS,
  truncateUtf8,
  readContextInjectionLimits,
  ContextBudget,
  materializeFile,
  materializeDirectory,
  materializeArtifact,
  resolveAllowedContextRoots,
  isRealPathInAllowedRoots,
  discoverSkillPath,
}
