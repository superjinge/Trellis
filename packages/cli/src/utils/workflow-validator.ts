/**
 * Deterministic workflow markdown validator (TS counterpart to Python
 * `common/workflow_check.py`).
 *
 * Enforces the runtime parser contracts relied on by SessionStart,
 * per-turn `[workflow-state:*]` hooks, `get_context.py --mode phase`,
 * and `get_context.py --mode continuation`.
 *
 * Rules:
 * - W01 (ERROR): Library filename under `.trellis/workflows/` must match `^[A-Za-z0-9_-]+\.md$`
 * - W02 (ERROR): `## Phase Index` must exist and be bounded by a subsequent `^## ` heading
 * - W03 (ERROR): `[workflow-state:<id>]` / `[/workflow-state:<id>]` strictly paired & non-empty;
 *                required set `{no_task, task_error, planning, in_progress}`
 *                (+ `{planning-inline, in_progress-inline}` when `subagents: true`)
 * - W04 (ERROR): Exactly one non-empty, closed, non-nested `[trellis-continuation]` block
 * - W05 (ERROR): Phase Index `### Phase` list steps (`- X.Y[a]`) and body `#### X.Y[a]` headings
 *                are bidirectionally reachable with non-empty bodies
 * - W06 (ERROR): Platform marker blocks `[A, B]` / `[/A, B]` strictly balanced; when
 *                `subagents: true`, steps with platform blocks must not filter to empty
 *                for any installed platform
 * - W08 (WARN/ERROR): Single `[workflow-state:*]` body > 1000 chars WARN, > 2000 chars ERROR
 */

import fs from "node:fs";
import path from "node:path";

export const WORKFLOW_ID_RE = /^[A-Za-z0-9_-]+$/;
export const WORKFLOW_FILENAME_RE = /^[A-Za-z0-9_-]+\.md$/;

export const BREADCRUMB_SOFT_CHAR_LIMIT = 1000;
export const BREADCRUMB_HARD_CHAR_LIMIT = 2000;

export interface WorkflowCapabilities {
  require_context_manifests: boolean;
  require_branch_on_archive: boolean;
  subagents: boolean;
}

export type WorkflowIssueSeverity = "error" | "warning";

export interface WorkflowIssue {
  code: string;
  severity: WorkflowIssueSeverity;
  message: string;
  line?: number;
}

export interface WorkflowValidationResult {
  ok: boolean;
  errors: WorkflowIssue[];
  warnings: WorkflowIssue[];
  capabilities: WorkflowCapabilities;
}

export interface ValidateWorkflowOptions {
  /** File path (repo-relative or absolute) used for W01 library filename validation. */
  filename?: string;
  /** Repository root used to auto-detect installed platforms and codex dispatch_mode. */
  repoRoot?: string;
  /** Explicit list of installed platform ids for W06 coverage checks (overrides auto-detection). */
  installedPlatforms?: string[];
}

export const DEFAULT_WORKFLOW_CAPABILITIES: WorkflowCapabilities = {
  require_context_manifests: true,
  require_branch_on_archive: true,
  subagents: true,
};

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const PHASE_INDEX_HEADING = "## Phase Index";
const H2_HEADING_RE = /^##\s+\S/;
const PHASE_SUBHEADING_RE = /^###\s+Phase\b/i;
const STEP_BULLET_RE = /^\s*-\s+(\d+\.\d+[A-Za-z]?)\b/;
const BAD_STEP_BULLET_RE =
  /^\s*-\s+(\d+[A-Za-z]+\.\d+[A-Za-z]*|\d+\.\d+[A-Za-z]{2,})\b/;
const STEP_HEADING_RE = /^####\s+(\d+\.\d+[A-Za-z]?)\b.*$/;
const BAD_STEP_HEADING_RE = /^####\s+\d/;

const STATE_OPEN_RE = /^\s*\[workflow-state:([A-Za-z0-9_-]+)\]\s*$/;
const STATE_CLOSE_RE = /^\s*\[\/workflow-state:([A-Za-z0-9_-]+)\]\s*$/;
const STATE_MALFORMED_RE = /^\s*\[\/?workflow-state(?::[^\]]*)?\].*$/;

const CONT_OPEN_RE = /^\s*\[trellis-continuation\]\s*$/;
const CONT_CLOSE_RE = /^\s*\[\/trellis-continuation\]\s*$/;
const CONT_MALFORMED_RE = /^\s*\[\/?trellis-continuation[^\]]*\].*$/;

const PLATFORM_MARKER_RE = /^\[(\/?)([A-Za-z][^[\]]*)\]\s*$/;

const PLATFORM_MARKER_LABELS: Record<string, string> = {
  claude: "Claude Code",
  kimi: "Kimi Code",
  omp: "Oh My Pi",
  dsh: "DeepSeek Harness",
};

const SHARED_AGENT_SKILLS_DIRS: readonly string[] = [
  ".codex",
  ".gemini",
  ".pi",
  ".dsh",
  ".kimi-code",
];

const PLATFORM_DIR_CHECKS: readonly {
  id: string;
  paths: readonly string[];
}[] = [
  { id: "claude", paths: [".claude"] },
  { id: "cursor", paths: [".cursor"] },
  { id: "opencode", paths: [".opencode"] },
  { id: "codex", paths: [".codex"] },
  { id: "kilo", paths: [".kilocode"] },
  { id: "kiro", paths: [".kiro"] },
  { id: "gemini", paths: [".gemini"] },
  { id: "devin", paths: [".devin"] },
  { id: "qoder", paths: [".qoder"] },
  { id: "codebuddy", paths: [".codebuddy"] },
  { id: "copilot", paths: [".github/copilot", ".github/hooks"] },
  { id: "droid", paths: [".factory"] },
  { id: "dsh", paths: [".dsh"] },
  { id: "pi", paths: [".pi"] },
  { id: "reasonix", paths: [".reasonix"] },
  { id: "zcode", paths: [".zcode"] },
  { id: "trae", paths: [".trae"] },
  { id: "omp", paths: [".omp"] },
  { id: "grok", paths: [".grok"] },
  { id: "kimi", paths: [".kimi-code"] },
  { id: "snow", paths: [".snow"] },
];

interface SplitFrontmatter {
  frontmatterLines: string[];
  body: string;
  bodyStartLine: number;
}

function normalizeNewlines(content: string): string {
  const withoutBom = content.startsWith("\uFEFF") ? content.slice(1) : content;
  return withoutBom.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function splitFrontmatter(content: string): SplitFrontmatter {
  const normalized = normalizeNewlines(content);
  const lines = normalized.split("\n");
  if (lines.length === 0 || lines[0].trim() !== "---") {
    return { frontmatterLines: [], body: normalized, bodyStartLine: 1 };
  }

  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === "---" || trimmed === "...") {
      return {
        frontmatterLines: lines.slice(1, i),
        body: lines.slice(i + 1).join("\n"),
        bodyStartLine: i + 2,
      };
    }
  }

  return { frontmatterLines: [], body: normalized, bodyStartLine: 1 };
}

export function stripInlineYamlComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === "#" &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(raw[i - 1]))
    ) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseYamlBoolean(raw: string): boolean | undefined {
  let cleaned = stripInlineYamlComment(raw);
  if (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  const lower = cleaned.toLowerCase();
  if (["true", "yes", "1", "on"].includes(lower)) return true;
  if (["false", "no", "0", "off"].includes(lower)) return false;
  return undefined;
}

/**
 * Strip optional leading YAML frontmatter (`--- ... ---`) from workflow markdown.
 */
export function stripFrontmatter(content: string): string {
  return splitFrontmatter(content).body;
}

/**
 * Parse optional boolean capability flags from leading YAML frontmatter.
 * All capabilities default to `true` for 100% backwards compatibility.
 */
export function parseWorkflowCapabilities(
  content: string,
): WorkflowCapabilities {
  const { frontmatterLines } = splitFrontmatter(content);
  const caps: WorkflowCapabilities = { ...DEFAULT_WORKFLOW_CAPABILITIES };

  for (const rawLine of frontmatterLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const [, key, rawVal] = match;
    const parsed = parseYamlBoolean(rawVal);
    if (parsed === undefined) continue;
    if (key === "require_context_manifests") {
      caps.require_context_manifests = parsed;
    } else if (key === "require_branch_on_archive") {
      caps.require_branch_on_archive = parsed;
    } else if (key === "subagents") {
      caps.subagents = parsed;
    }
  }

  return caps;
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Detect installed AI platforms in a project repository.
 */
export function detectInstalledPlatforms(repoRoot: string): string[] {
  const detected = new Set<string>();
  for (const entry of PLATFORM_DIR_CHECKS) {
    const exists = entry.paths.some((rel) =>
      isDirectory(path.join(repoRoot, rel)),
    );
    if (exists) {
      detected.add(entry.id);
    }
  }

  // Antigravity detection (mirrors Python common/workflow_check.py):
  // `.agent/`, `.agents/{hooks,agents}`, or `.agents/hooks.json` unambiguously
  // indicate Antigravity. A bare `.agents/` also counts when no other
  // shared-agent-skills host is present.
  if (
    isDirectory(path.join(repoRoot, ".agent")) ||
    isDirectory(path.join(repoRoot, ".agents", "hooks")) ||
    isDirectory(path.join(repoRoot, ".agents", "agents")) ||
    isFile(path.join(repoRoot, ".agents", "hooks.json"))
  ) {
    detected.add("antigravity");
  } else if (isDirectory(path.join(repoRoot, ".agents"))) {
    const hasOtherSharedHost = SHARED_AGENT_SKILLS_DIRS.some((dir) =>
      isDirectory(path.join(repoRoot, dir)),
    );
    if (!hasOtherSharedHost) {
      detected.add("antigravity");
    }
  }

  return [...detected].sort();
}

function readCodexDispatchMode(repoRoot?: string): "auto" | "inline" {
  if (!repoRoot) return "auto";
  const configPath = path.join(repoRoot, ".trellis", "config.yaml");
  if (!fs.existsSync(configPath)) return "auto";

  let text: string;
  try {
    text = fs.readFileSync(configPath, "utf-8");
  } catch {
    return "auto";
  }

  let inCodex = false;
  let sectionIndent = -1;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!inCodex) {
      if (/^codex\s*:\s*(#.*)?$/.test(trimmed)) {
        inCodex = true;
        sectionIndent = rawLine.length - rawLine.trimStart().length;
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent <= sectionIndent) break;
    const match = /^dispatch_mode\s*:\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    let val = stripInlineYamlComment(match[1]);
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1).trim();
    }
    const lower = val.toLowerCase();
    if (lower === "auto" || lower === "sub-agent") return "auto";
    return "inline";
  }
  return "auto";
}

function resolveEffectivePlatform(
  platform: string,
  codexMode: "auto" | "inline",
): string {
  const lower = platform.trim().toLowerCase();
  if (PLATFORM_MARKER_LABELS[lower]) {
    return PLATFORM_MARKER_LABELS[lower];
  }
  if (lower === "codex") {
    return codexMode === "inline" ? "codex-inline" : "codex-sub-agent";
  }
  return platform;
}

function normalizePlatformName(name: string): string {
  return name.toLowerCase().replace(/[-_\s]/g, "");
}

function parsePlatformMarker(
  line: string,
): { isClosing: boolean; names: string[] } | null {
  const match = PLATFORM_MARKER_RE.exec(line);
  if (!match) return null;
  const rawBody = match[2].trim();
  if (
    rawBody.includes(":") ||
    rawBody === "workflow-state" ||
    rawBody === "trellis-continuation" ||
    /^(?:workflow-state|trellis-continuation)\s/.test(rawBody)
  ) {
    return null;
  }
  const names = rawBody
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (names.length === 0) return null;
  return { isClosing: match[1] === "/", names };
}

function platformMatches(platform: string, blockNames: string[]): boolean {
  const needle = normalizePlatformName(platform);
  return blockNames.some((name) => normalizePlatformName(name) === needle);
}

function filterPlatform(content: string, platform: string): string {
  const lines = content.split("\n");
  const out: string[] = [];
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
  let inBlock = false;
  let keepBlock = false;

  for (const line of lines) {
    if (updateFenceState(line, fence) || fence.inFence) {
      if (!inBlock || keepBlock) {
        out.push(line);
      }
      continue;
    }

    const marker = parsePlatformMarker(line);
    if (marker !== null) {
      if (!marker.isClosing) {
        inBlock = true;
        keepBlock = platformMatches(platform, marker.names);
      } else {
        inBlock = false;
        keepBlock = false;
      }
      continue;
    }
    if (inBlock) {
      if (keepBlock) out.push(line);
      continue;
    }
    out.push(line);
  }

  return out.join("\n").trim();
}

function hasPlatformMarkersOutsideFences(lines: string[]): boolean {
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
  for (const line of lines) {
    if (updateFenceState(line, fence) || fence.inFence) continue;
    if (parsePlatformMarker(line) !== null) return true;
  }
  return false;
}

function hasUnbalancedPlatformMarkers(lines: string[]): boolean {
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
  let openSet: Set<string> | null = null;
  for (const line of lines) {
    if (updateFenceState(line, fence) || fence.inFence) continue;
    const marker = parsePlatformMarker(line);
    if (marker === null) continue;
    if (!marker.isClosing) {
      if (openSet !== null) return true;
      openSet = new Set(marker.names.map(normalizePlatformName));
    } else {
      if (openSet === null) return true;
      const closeSet = new Set(marker.names.map(normalizePlatformName));
      const sameSize = openSet.size === closeSet.size;
      const allMatch =
        sameSize && [...openSet].every((name) => closeSet.has(name));
      if (!allMatch) return true;
      openSet = null;
    }
  }
  return openSet !== null;
}

function extractLibraryWorkflowRelPath(filename: string): string | null {
  const normalized = filename.replace(/\\/g, "/").trim();
  const marker = ".trellis/workflows/";
  const trellisIdx = normalized.indexOf(marker);
  if (
    trellisIdx !== -1 &&
    (trellisIdx === 0 || normalized[trellisIdx - 1] === "/")
  ) {
    return normalized.slice(trellisIdx + marker.length);
  }
  if (normalized.startsWith("workflows/")) {
    return normalized.slice("workflows/".length);
  }
  return null;
}

function updateFenceState(
  line: string,
  state: { inFence: boolean; fenceChar: string; fenceLen: number },
): boolean {
  const match = FENCE_RE.exec(line);
  if (!match) return false;
  const marker = match[1];
  if (!state.inFence) {
    state.inFence = true;
    state.fenceChar = marker[0];
    state.fenceLen = marker.length;
    return true;
  }
  if (
    marker[0] === state.fenceChar &&
    marker.length >= state.fenceLen &&
    line.slice(match[0].length).trim() === ""
  ) {
    state.inFence = false;
    state.fenceChar = "";
    state.fenceLen = 0;
    return true;
  }
  return false;
}

function maskHtmlComments(lines: string[]): string[] {
  const result: string[] = [];
  const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
  let inComment = false;

  for (const line of lines) {
    if (!inComment && (updateFenceState(line, fence) || fence.inFence)) {
      result.push(line);
      continue;
    }

    let out = "";
    let cursor = 0;
    while (cursor < line.length) {
      if (inComment) {
        const endIdx = line.indexOf("-->", cursor);
        if (endIdx === -1) {
          cursor = line.length;
        } else {
          inComment = false;
          cursor = endIdx + 3;
        }
      } else {
        const startIdx = line.indexOf("<!--", cursor);
        if (startIdx === -1) {
          out += line.slice(cursor);
          cursor = line.length;
        } else {
          out += line.slice(cursor, startIdx);
          inComment = true;
          cursor = startIdx + 4;
        }
      }
    }
    result.push(out);
  }

  return result;
}

/**
 * Validate workflow markdown content against W01–W06 and W08 rules.
 */
export function validateWorkflowContent(
  content: string,
  options: ValidateWorkflowOptions = {},
): WorkflowValidationResult {
  const errors: WorkflowIssue[] = [];
  const warnings: WorkflowIssue[] = [];

  const pushIssue = (issue: WorkflowIssue): void => {
    if (issue.severity === "error") errors.push(issue);
    else warnings.push(issue);
  };

  const capabilities = parseWorkflowCapabilities(content);
  const { body, bodyStartLine } = splitFrontmatter(content);
  const lines = maskHtmlComments(body.split("\n"));
  const lineNo = (idx: number): number => bodyStartLine + idx;

  // W01: Filename check for `.trellis/workflows/` library files
  if (options.filename) {
    const libraryRelPath = extractLibraryWorkflowRelPath(options.filename);
    if (
      libraryRelPath !== null &&
      (libraryRelPath.includes("/") ||
        !WORKFLOW_FILENAME_RE.test(libraryRelPath))
    ) {
      pushIssue({
        code: "W01",
        severity: "error",
        message: `Invalid workflow library filename "${libraryRelPath}". Files under .trellis/workflows/ must match ^[A-Za-z0-9_-]+\\.md$ with no subdirectories.`,
      });
    }
  }

  // W02: `## Phase Index` and subsequent `^## ` heading boundary
  let phaseIndexStart: number | null = null;
  let phaseIndexEnd: number | null = null;
  {
    const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    for (let i = 0; i < lines.length; i++) {
      if (updateFenceState(lines[i], fence) || fence.inFence) continue;
      const trimmed = lines[i].trim();
      if (phaseIndexStart === null) {
        if (trimmed === PHASE_INDEX_HEADING) {
          phaseIndexStart = i;
        }
      } else if (H2_HEADING_RE.test(trimmed)) {
        phaseIndexEnd = i;
        break;
      }
    }
    if (phaseIndexStart === null) {
      pushIssue({
        code: "W02",
        severity: "error",
        message: 'Missing "## Phase Index" section.',
      });
    } else if (phaseIndexEnd === null) {
      pushIssue({
        code: "W02",
        severity: "error",
        message:
          'Missing a subsequent "## " heading after "## Phase Index" to bound SessionStart extraction.',
        line: lineNo(phaseIndexStart),
      });
    }
  }

  // W03 & W08: `[workflow-state:*]` pairing, required statuses, and char budget
  {
    const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    const seenStates = new Map<string, { body: string; line: number }>();
    let current: { id: string; line: number; bodyLines: string[] } | null =
      null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (
        current === null &&
        (updateFenceState(line, fence) || fence.inFence)
      ) {
        continue;
      }

      const openMatch = STATE_OPEN_RE.exec(line);
      if (openMatch) {
        const id = openMatch[1];
        if (current !== null) {
          pushIssue({
            code: "W03",
            severity: "error",
            message: `Nested [workflow-state:${id}] inside unclosed [workflow-state:${current.id}].`,
            line: lineNo(i),
          });
        } else {
          current = { id, line: lineNo(i), bodyLines: [] };
        }
        continue;
      }

      const closeMatch = STATE_CLOSE_RE.exec(line);
      if (closeMatch) {
        const id = closeMatch[1];
        if (current === null) {
          pushIssue({
            code: "W03",
            severity: "error",
            message: `Unexpected closing tag [/workflow-state:${id}] without matching opening tag.`,
            line: lineNo(i),
          });
        } else if (current.id !== id) {
          pushIssue({
            code: "W03",
            severity: "error",
            message: `Mismatched closing tag [/workflow-state:${id}] for [workflow-state:${current.id}] (opened at line ${current.line}).`,
            line: lineNo(i),
          });
          current = null;
        } else {
          const text = current.bodyLines.join("\n").trim();
          if (!text) {
            pushIssue({
              code: "W03",
              severity: "error",
              message: `Empty [workflow-state:${id}] block.`,
              line: current.line,
            });
          } else {
            seenStates.set(id, { body: text, line: current.line });
            if (text.length > BREADCRUMB_HARD_CHAR_LIMIT) {
              pushIssue({
                code: "W08",
                severity: "error",
                message: `[workflow-state:${id}] is ${text.length} chars (exceeds hard limit of ${BREADCRUMB_HARD_CHAR_LIMIT} chars).`,
                line: current.line,
              });
            } else if (text.length > BREADCRUMB_SOFT_CHAR_LIMIT) {
              pushIssue({
                code: "W08",
                severity: "warning",
                message: `[workflow-state:${id}] is ${text.length} chars (exceeds recommended soft limit of ${BREADCRUMB_SOFT_CHAR_LIMIT} chars).`,
                line: current.line,
              });
            }
          }
          current = null;
        }
        continue;
      }

      if (STATE_MALFORMED_RE.test(line)) {
        pushIssue({
          code: "W03",
          severity: "error",
          message: `Malformed workflow-state marker: "${line.trim()}".`,
          line: lineNo(i),
        });
        continue;
      }

      if (current !== null) {
        current.bodyLines.push(line);
      }
    }

    if (current !== null) {
      pushIssue({
        code: "W03",
        severity: "error",
        message: `Unclosed [workflow-state:${current.id}] block.`,
        line: current.line,
      });
    }

    const requiredStates = [
      "no_task",
      "task_error",
      "planning",
      "in_progress",
      ...(capabilities.subagents
        ? ["planning-inline", "in_progress-inline"]
        : []),
    ];
    const missingStates = requiredStates.filter((id) => !seenStates.has(id));
    if (missingStates.length > 0) {
      pushIssue({
        code: "W03",
        severity: "error",
        message: `Missing required [workflow-state:*] block(s): ${missingStates.join(", ")}.`,
      });
    }
  }

  // W04: `[trellis-continuation]` strict fail-closed contract
  {
    const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    let inBlock = false;
    let openLine = 0;
    let currentLines: string[] = [];
    const blocks: { line: number; body: string }[] = [];
    let structuralError = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!inBlock && (updateFenceState(line, fence) || fence.inFence)) {
        continue;
      }

      if (CONT_OPEN_RE.test(line)) {
        if (inBlock) {
          pushIssue({
            code: "W04",
            severity: "error",
            message: "Nested [trellis-continuation] block.",
            line: lineNo(i),
          });
          structuralError = true;
        } else {
          inBlock = true;
          openLine = lineNo(i);
          currentLines = [];
        }
        continue;
      }

      if (CONT_CLOSE_RE.test(line)) {
        if (!inBlock) {
          pushIssue({
            code: "W04",
            severity: "error",
            message: "Unexpected closing [/trellis-continuation] tag.",
            line: lineNo(i),
          });
          structuralError = true;
        } else {
          inBlock = false;
          blocks.push({
            line: openLine,
            body: currentLines.join("\n").trim(),
          });
          currentLines = [];
        }
        continue;
      }

      if (CONT_MALFORMED_RE.test(line)) {
        pushIssue({
          code: "W04",
          severity: "error",
          message: `Malformed continuation marker: "${line.trim()}".`,
          line: lineNo(i),
        });
        structuralError = true;
        continue;
      }

      if (inBlock) {
        currentLines.push(line);
      }
    }

    if (inBlock) {
      pushIssue({
        code: "W04",
        severity: "error",
        message: "Unclosed [trellis-continuation] block.",
        line: openLine,
      });
    } else if (blocks.length === 0 && !structuralError) {
      pushIssue({
        code: "W04",
        severity: "error",
        message: "Missing required [trellis-continuation] block.",
      });
    } else if (blocks.length > 1) {
      pushIssue({
        code: "W04",
        severity: "error",
        message: `Duplicate [trellis-continuation] blocks (${blocks.length} found; exactly 1 required).`,
        line: blocks[1].line,
      });
    } else if (blocks.length === 1 && !blocks[0].body) {
      pushIssue({
        code: "W04",
        severity: "error",
        message: "Empty [trellis-continuation] block.",
        line: blocks[0].line,
      });
    }
  }

  // W05: Bidirectional step reachability (Phase Index `### Phase` bullets <-> body `#### X.Y`)
  const bodySteps = new Map<
    string,
    { line: number; bodyLines: string[]; hasPlatformMarkers: boolean }
  >();
  {
    const indexSteps = new Map<string, number>();

    if (phaseIndexStart !== null) {
      const piEnd = phaseIndexEnd ?? lines.length;
      const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
      let inStateBlock = false;
      let inContBlock = false;
      let inPhaseSubsection = false;

      for (let i = phaseIndexStart + 1; i < piEnd; i++) {
        const line = lines[i];
        if (!inStateBlock && !inContBlock) {
          if (updateFenceState(line, fence) || fence.inFence) continue;
        }
        if (STATE_OPEN_RE.test(line)) {
          inStateBlock = true;
          continue;
        }
        if (STATE_CLOSE_RE.test(line)) {
          inStateBlock = false;
          continue;
        }
        if (inStateBlock) continue;

        if (CONT_OPEN_RE.test(line)) {
          inContBlock = true;
          continue;
        }
        if (CONT_CLOSE_RE.test(line)) {
          inContBlock = false;
          continue;
        }
        if (inContBlock) continue;

        const trimmed = line.trim();
        if (PHASE_SUBHEADING_RE.test(trimmed)) {
          inPhaseSubsection = true;
          continue;
        }
        if (trimmed.startsWith("### ")) {
          inPhaseSubsection = false;
          continue;
        }

        if (inPhaseSubsection) {
          const badBullet = BAD_STEP_BULLET_RE.exec(line);
          if (badBullet) {
            pushIssue({
              code: "W05",
              severity: "error",
              message: `Invalid step id "${badBullet[1]}" in Phase Index; expected numeric X.Y or single-letter suffix X.Ya.`,
              line: lineNo(i),
            });
            continue;
          }
          const bulletMatch = STEP_BULLET_RE.exec(line);
          if (bulletMatch) {
            const id = bulletMatch[1];
            if (!indexSteps.has(id)) {
              indexSteps.set(id, lineNo(i));
            }
          }
        }
      }
    }

    // Collect body `#### X.Y` step headings
    const bodyScanStart = phaseIndexEnd ?? 0;
    const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    let activeStep: { id: string; line: number; bodyLines: string[] } | null =
      null;

    const finalizeStep = (): void => {
      if (!activeStep) return;
      const trimmedLines = [...activeStep.bodyLines];
      // Strip trailing blank lines and section-ending horizontal rules (`---`)
      while (trimmedLines.length > 0) {
        const last = trimmedLines[trimmedLines.length - 1].trim();
        if (last === "" || last === "---") {
          trimmedLines.pop();
        } else {
          break;
        }
      }
      const stepBody = trimmedLines.join("\n").trim();
      if (!stepBody) {
        pushIssue({
          code: "W05",
          severity: "error",
          message: `Step "#### ${activeStep.id}" has an empty body.`,
          line: activeStep.line,
        });
      }
      const hasPlatformMarkers = hasPlatformMarkersOutsideFences(trimmedLines);
      bodySteps.set(activeStep.id, {
        line: activeStep.line,
        bodyLines: trimmedLines,
        hasPlatformMarkers,
      });
      activeStep = null;
    };

    for (let i = bodyScanStart; i < lines.length; i++) {
      const line = lines[i];
      if (updateFenceState(line, fence) || fence.inFence) {
        if (activeStep) activeStep.bodyLines.push(line);
        continue;
      }

      if (line.startsWith("## ") || line.startsWith("### ")) {
        finalizeStep();
        continue;
      }

      if (line.startsWith("#### ")) {
        finalizeStep();
        const stepMatch = STEP_HEADING_RE.exec(line);
        if (stepMatch) {
          const id = stepMatch[1];
          if (bodySteps.has(id)) {
            pushIssue({
              code: "W05",
              severity: "error",
              message: `Duplicate step heading "#### ${id}".`,
              line: lineNo(i),
            });
          } else {
            activeStep = { id, line: lineNo(i), bodyLines: [] };
          }
        } else if (BAD_STEP_HEADING_RE.test(line)) {
          pushIssue({
            code: "W05",
            severity: "error",
            message: `Invalid step heading "${line.trim()}"; expected "#### X.Y" or "#### X.Ya".`,
            line: lineNo(i),
          });
        }
        continue;
      }

      if (activeStep) {
        activeStep.bodyLines.push(line);
      }
    }
    finalizeStep();

    if (indexSteps.size === 0) {
      pushIssue({
        code: "W05",
        severity: "error",
        message:
          'No step list items (`- X.Y ...`) found under "### Phase ..." sections in "## Phase Index".',
        line: phaseIndexStart !== null ? lineNo(phaseIndexStart) : undefined,
      });
    }
    if (bodySteps.size === 0) {
      pushIssue({
        code: "W05",
        severity: "error",
        message: 'No "#### X.Y" step sections found in workflow body.',
      });
    }
    if (phaseIndexStart !== null && phaseIndexEnd !== null) {
      for (const [id, line] of indexSteps) {
        if (!bodySteps.has(id)) {
          pushIssue({
            code: "W05",
            severity: "error",
            message: `Step "${id}" listed in Phase Index has no matching "#### ${id}" heading in the workflow body.`,
            line,
          });
        }
      }
      for (const [id, info] of bodySteps) {
        if (!indexSteps.has(id)) {
          pushIssue({
            code: "W05",
            severity: "error",
            message: `Step "#### ${id}" is not listed under any "### Phase" section in "## Phase Index".`,
            line: info.line,
          });
        }
      }
    }
  }

  // W06: Platform marker balance + installed platform coverage
  {
    const fence = { inFence: false, fenceChar: "", fenceLen: 0 };
    let openMarker: { names: string[]; line: number; raw: string } | null =
      null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (updateFenceState(line, fence) || fence.inFence) continue;
      const marker = parsePlatformMarker(line);
      if (marker === null) continue;

      if (!marker.isClosing) {
        if (openMarker !== null) {
          pushIssue({
            code: "W06",
            severity: "error",
            message: `Nested platform marker "${line.trim()}" inside unclosed "${openMarker.raw}" (opened at line ${openMarker.line}).`,
            line: lineNo(i),
          });
        } else {
          openMarker = {
            names: marker.names,
            line: lineNo(i),
            raw: line.trim(),
          };
        }
      } else {
        if (openMarker === null) {
          pushIssue({
            code: "W06",
            severity: "error",
            message: `Orphan closing platform marker "${line.trim()}" without matching opening marker.`,
            line: lineNo(i),
          });
        } else {
          const openSet = new Set(openMarker.names.map(normalizePlatformName));
          const closeSet = new Set(marker.names.map(normalizePlatformName));
          const sameSize = openSet.size === closeSet.size;
          const allMatch =
            sameSize && [...openSet].every((name) => closeSet.has(name));
          if (!allMatch) {
            pushIssue({
              code: "W06",
              severity: "error",
              message: `Mismatched closing platform marker "${line.trim()}" for "${openMarker.raw}" (opened at line ${openMarker.line}).`,
              line: lineNo(i),
            });
          }
          openMarker = null;
        }
      }
    }

    if (openMarker !== null) {
      pushIssue({
        code: "W06",
        severity: "error",
        message: `Unclosed platform marker "${openMarker.raw}".`,
        line: openMarker.line,
      });
    }

    // Coverage check: when subagents is true, every step with balanced platform
    // blocks must yield non-empty instructions for every installed platform.
    // Steps that already have a marker balance error are skipped to avoid noisy
    // cascading coverage failures.
    if (capabilities.subagents) {
      const installed =
        options.installedPlatforms ??
        (options.repoRoot ? detectInstalledPlatforms(options.repoRoot) : []);
      if (installed.length > 0) {
        const codexMode = readCodexDispatchMode(options.repoRoot);
        for (const [stepId, info] of bodySteps) {
          if (!info.hasPlatformMarkers) continue;
          if (hasUnbalancedPlatformMarkers(info.bodyLines)) continue;
          const stepText = info.bodyLines.join("\n");
          for (const platform of installed) {
            const effective = resolveEffectivePlatform(platform, codexMode);
            const filtered = filterPlatform(stepText, effective);
            if (!filtered) {
              pushIssue({
                code: "W06",
                severity: "error",
                message: `Step "#### ${stepId}" filters to empty content for installed platform "${platform}" (effective marker "${effective}").`,
                line: info.line,
              });
            }
          }
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    capabilities,
  };
}

/**
 * Read and validate a workflow markdown file from disk.
 */
export function validateWorkflowFile(
  filePath: string,
  options: { repoRoot?: string; installedPlatforms?: string[] } = {},
): WorkflowValidationResult {
  const content = fs.readFileSync(filePath, "utf-8");
  return validateWorkflowContent(content, {
    filename: filePath,
    repoRoot: options.repoRoot,
    installedPlatforms: options.installedPlatforms,
  });
}

/**
 * Generate a minimal, self-contained workflow template (e.g. for verification,
 * audit, or documentation-only workflows) with capability flags pre-configured
 * so it passes `trellis workflow validate --strict` out of the box.
 */
export function generateMinimalWorkflowTemplate(id: string): string {
  return `---
require_context_manifests: false
require_branch_on_archive: false
subagents: false
---

# Minimal Workflow (\`${id}\`)

<!-- Lightweight workflow variant for verification, audit, or non-code tasks.
     Frontmatter capabilities disable empty-jsonl start gates, archive branch
     checks, and sub-agent platform routing requirements. -->

---

## Phase Index

\`\`\`
Phase 1: Plan    → 1.0 create → 1.1 scope & checklist (prd.md) → 1.2 start
Phase 2: Execute → 2.1 run verification / workflow steps
Phase 3: Finish  → 3.1 record findings → 3.2 archive & journal
\`\`\`

### Request Triage

- Small one-off check: ask whether to create a Trellis task; if no, skip Trellis.
- Full verification or structured review: ask to create a task with \`--workflow ${id}\`.

[workflow-state:no_task]
No active task (\`${id}\`). Classify the request and ask for task-creation consent before creating a task with \`--workflow ${id}\`.
[/workflow-state:no_task]

[workflow-state:task_error]
The active task record could not be read. Do not create or activate another task; inspect and repair its \`task.json\` first.
[/workflow-state:task_error]

### Phase 1: Plan
- 1.0 Create task \`[required · once]\` (\`--workflow ${id}\`)
- 1.1 Write scope & checklist \`[required · once]\` (\`prd.md\`)
- 1.2 Activate task \`[required · once]\` (\`task.py start <task-dir>\`)

[workflow-state:planning]
Workflow \`${id}\` (Phase 1 planning): write a concise \`prd.md\` with scope and acceptance checklist, confirm with the user, then run \`task.py start <task-dir>\` in the main session.
[/workflow-state:planning]

### Phase 2: Execute
- 2.1 Execute & record evidence \`[required · repeatable]\`

[workflow-state:in_progress]
Workflow \`${id}\` (Phase 2/3): execute the checklist in \`prd.md\`, record evidence/verdicts in step 3.1, then run \`task.py archive <task-dir>\` and \`add_session.py\` in step 3.2.
[/workflow-state:in_progress]

### Phase 3: Finish
- 3.1 Persist findings & verdict \`[required · once]\`
- 3.2 Archive & record session \`[required · once]\`

### Rules

1. Run steps in order within each phase; \`[required]\` steps cannot be skipped.
2. Keep \`prd.md\` concise and update acceptance statuses as evidence is collected.

[trellis-continuation]
Resume only the active task bound in \`## CURRENT TASK\` from \`get_context.py\` (never pick a task from \`## ACTIVE TASKS\`).
If the active task pointer is missing, stale, conflicting, or unreadable, stop and report that state before doing any work.

Route by \`task.json.status\` and existing task artifacts (\`${id}\` workflow):
- \`status=planning\`, \`prd.md\` incomplete → **1.1** (write concise scope & acceptance checklist)
- \`status=planning\`, \`prd.md\` ready → **1.2** (confirm with user and run \`task.py start <task-dir>\` in the main session)
- \`status=in_progress\`, acceptance items pending → **2.1** (execute and update \`prd.md\`)
- \`status=in_progress\`, all items settled → **3.1** (persist findings) → **3.2** (archive & journal)

Load step details via \`python3 ./.trellis/scripts/get_context.py --mode phase --step <X.Y>\`.
[/trellis-continuation]

---

## Phase 1: Plan

#### 1.0 Create task \`[required · once]\`

Create the task directory after user consent:

\`\`\`bash
python3 ./.trellis/scripts/task.py create "<task title>" --description "<summary>" --slug <name> --workflow ${id}
\`\`\`

#### 1.1 Write scope & checklist \`[required · once]\`

Write a concise \`prd.md\` with target environment/scope, numbered acceptance criteria, and expected evidence output.

#### 1.2 Activate task \`[required · once]\`

Confirm the checklist with the user, then activate the task in the main session:

\`\`\`bash
python3 ./.trellis/scripts/task.py start <task-dir>
\`\`\`

---

## Phase 2: Execute

#### 2.1 Execute & record evidence \`[required · repeatable]\`

Work through each acceptance criterion in \`prd.md\`, record concrete observations and command outputs, and update item statuses as you go.

---

## Phase 3: Finish

#### 3.1 Persist findings & verdict \`[required · once]\`

Summarize final verdicts and link any generated reports or evidence files inside \`prd.md\`.

#### 3.2 Archive & record session \`[required · once]\`

Archive the completed task and record the session journal:

\`\`\`bash
python3 ./.trellis/scripts/task.py archive <task-dir>
python3 ./.trellis/scripts/add_session.py --title "<title>" --summary "<concise summary>"
\`\`\`
`;
}
