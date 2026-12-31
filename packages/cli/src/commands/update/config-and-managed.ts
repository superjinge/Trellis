import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";

import { DIR_NAMES, FILE_NAMES } from "../../constants/paths.js";
import type { ConfigSectionAdded } from "../../types/migration.js";
import { computeHash } from "../../utils/template-hash.js";
import { agentsMdContent } from "../../templates/markdown/index.js";
import {
  COPILOT_INSTRUCTIONS_BLOCK_END,
  COPILOT_INSTRUCTIONS_BLOCK_START,
  COPILOT_INSTRUCTIONS_PATH,
  getCopilotInstructions,
} from "../../templates/copilot/index.js";
import { loadSpecRegistryConfig } from "../../utils/registry-config.js";
import {
  TRELLIS_BLOCK_END,
  TRELLIS_BLOCK_START,
} from "../../utils/managed-paths.js";

export const CLAUDE_SETTINGS_PATH = ".claude/settings.json";
export const WORKFLOW_GITIGNORE_PATH = `${DIR_NAMES.WORKFLOW}/.gitignore`;

const LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES = new Set<string>([
  // v0.5.0-beta.17 and earlier wrote AGENTS.md but did not hash-track it.
  // This hash is the pristine Trellis-managed block before the Subagents
  // section was added, so old untouched projects can be updated without a
  // false "modified by you" conflict.
  "c1f511b1cfc1902f2147da159f09cc51f380b0c9e341cdb3ac5dea5233f3e307",
]);

// Paths that should never be touched (true user data)
// spec/ is user-customized content created during init; update should never modify it
export const PROTECTED_PATHS = [
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.WORKSPACE}`, // workspace/
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.TASKS}`, // tasks/
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.SPEC}`, // spec/
  `${DIR_NAMES.WORKFLOW}/workflows`, // workflows/ (user-managed workflow library)
  `${DIR_NAMES.WORKFLOW}/.developer`,
  `${DIR_NAMES.WORKFLOW}/.current-task`,
];

export const DEFAULT_WORKFLOW_SCALAR_RE =
  /^(['"]?[A-Za-z0-9_-]+['"]?(?:\s+#.*)?)$/;
export const DEFAULT_BASE_BRANCH_SCALAR_RE =
  /^(['"]?[A-Za-z0-9._/-]+['"]?(?:\s+#.*)?)$/;

const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;

function escapeRegExp(value: string): string {
  return value.replace(REGEX_META_RE, "\\$&");
}

function getManagedBlock(
  content: string,
  startMarker: string,
  endMarker: string,
): string | null {
  const start = content.indexOf(startMarker);
  if (start === -1) {
    return null;
  }

  const end = content.indexOf(endMarker, start);
  if (end === -1) {
    return null;
  }

  return content.slice(start, end + endMarker.length);
}

function getTrellisManagedBlock(content: string): string | null {
  return getManagedBlock(content, TRELLIS_BLOCK_START, TRELLIS_BLOCK_END);
}

function replaceManagedBlock(
  existingContent: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string | null {
  const existingStart = existingContent.indexOf(startMarker);
  if (existingStart === -1) {
    return null;
  }

  const existingEnd = existingContent.indexOf(endMarker, existingStart);
  if (existingEnd === -1) {
    return null;
  }

  const templateBlock = getManagedBlock(
    templateContent,
    startMarker,
    endMarker,
  );
  if (!templateBlock) {
    return null;
  }

  return (
    existingContent.slice(0, existingStart) +
    templateBlock +
    existingContent.slice(existingEnd + endMarker.length)
  );
}

function mergeManagedBlockContent(
  existingContent: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string {
  const replaced = replaceManagedBlock(
    existingContent,
    templateContent,
    startMarker,
    endMarker,
  );
  if (replaced !== null) {
    return replaced;
  }

  const templateBlock = getManagedBlock(
    templateContent,
    startMarker,
    endMarker,
  );
  if (!templateBlock) {
    return templateContent;
  }

  const trimmed = existingContent.replace(/\s+$/, "");
  return `${trimmed}\n\n${templateBlock}\n`;
}

function buildManagedBlockTemplate(
  cwd: string,
  relativePath: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string {
  const fullPath = path.join(cwd, ...relativePath.split("/"));
  if (!fs.existsSync(fullPath)) {
    return templateContent;
  }

  const existingContent = fs.readFileSync(fullPath, "utf-8");
  return mergeManagedBlockContent(
    existingContent,
    templateContent,
    startMarker,
    endMarker,
  );
}

export function buildAgentsMdTemplate(cwd: string): string {
  return buildManagedBlockTemplate(
    cwd,
    FILE_NAMES.AGENTS,
    agentsMdContent,
    TRELLIS_BLOCK_START,
    TRELLIS_BLOCK_END,
  );
}

export function buildCopilotInstructionsTemplate(cwd: string): string {
  return buildManagedBlockTemplate(
    cwd,
    COPILOT_INSTRUCTIONS_PATH,
    getCopilotInstructions(),
    COPILOT_INSTRUCTIONS_BLOCK_START,
    COPILOT_INSTRUCTIONS_BLOCK_END,
  );
}

/** Match update.skip using the existing exact-path or directory-prefix rules. */
export function matchesUpdateSkipPath(
  filePath: string,
  skipPaths: string[],
): boolean {
  return skipPaths.some(
    (skip) =>
      filePath === skip ||
      filePath.startsWith(skip.endsWith("/") ? skip : skip + "/"),
  );
}

export function isKnownUntrackedTemplate(
  relativePath: string,
  existingContent: string,
): boolean {
  if (relativePath !== FILE_NAMES.AGENTS) {
    return false;
  }

  const managedBlock = getTrellisManagedBlock(existingContent);
  if (!managedBlock) {
    return false;
  }

  return LEGACY_UNTRACKED_AGENTS_MD_BLOCK_HASHES.has(computeHash(managedBlock));
}

export function isSafeUntrackedCopilotInstructionsMerge(
  relativePath: string,
  existingContent: string,
  newContent: string,
): boolean {
  if (relativePath !== COPILOT_INSTRUCTIONS_PATH) {
    return false;
  }

  if (
    getManagedBlock(
      existingContent,
      COPILOT_INSTRUCTIONS_BLOCK_START,
      COPILOT_INSTRUCTIONS_BLOCK_END,
    )
  ) {
    return false;
  }

  return (
    mergeManagedBlockContent(
      existingContent,
      getCopilotInstructions(),
      COPILOT_INSTRUCTIONS_BLOCK_START,
      COPILOT_INSTRUCTIONS_BLOCK_END,
    ) === newContent
  );
}

/**
 * Check if a path is blocked by PROTECTED_PATHS
 */
export function isProtectedPath(filePath: string): boolean {
  return PROTECTED_PATHS.some(
    (pp) =>
      filePath === pp || filePath.startsWith(pp.endsWith("/") ? pp : pp + "/"),
  );
}

/**
 * Load update.skip paths from .trellis/config.yaml
 *
 * Parses simple YAML structure:
 *   update:
 *     skip:
 *       - path1
 *       - path2
 *
 * @internal Exported for testing only
 */
export function loadUpdateSkipPaths(cwd: string): string[] {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) return [];

  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const lines = content.split("\n");
    const paths: string[] = [];
    let inUpdate = false;
    let inSkip = false;

    for (const line of lines) {
      const trimmed = line.trimEnd();

      // Check for "update:" section (no indentation or at root level)
      if (/^update:\s*$/.test(trimmed)) {
        inUpdate = true;
        inSkip = false;
        continue;
      }

      // Check for "skip:" under update (indented)
      if (inUpdate && /^\s+skip:\s*$/.test(trimmed)) {
        inSkip = true;
        continue;
      }

      // Collect list items under skip
      if (inSkip) {
        const match = trimmed.match(/^\s+-\s+(.+)$/);
        if (match) {
          paths.push(match[1].trim().replace(/^['"]|['"]$/g, ""));
          continue;
        }
        // If line is non-empty and not a list item, we've left the skip section
        if (trimmed !== "" && !trimmed.startsWith("#")) {
          inSkip = false;
          inUpdate = false;
        }
      }

      // If we're in update but hit a non-indented line, we've left the update section
      if (
        inUpdate &&
        trimmed !== "" &&
        !trimmed.startsWith(" ") &&
        !trimmed.startsWith("#")
      ) {
        inUpdate = false;
        inSkip = false;
      }
    }

    return paths;
  } catch {
    // Config exists but failed to parse — warn user that skip rules won't apply
    console.warn(
      `Warning: failed to parse ${configPath}, update.skip rules will not be applied`,
    );
    return [];
  }
}

/**
 * Extract a "section" from a config.yaml-style template by sectionHeading.
 *
 * A section is delimited by `#---...---` separator lines (the same pattern
 * used in the bundled `config.yaml` template). The first line inside the
 * separator block whose `# ` content matches `sectionHeading` identifies the
 * section; the section spans from that opening separator block through the
 * line preceding the next `#---` separator block (or EOF).
 *
 * Returns the extracted text including its leading separator block, or `null`
 * when no matching section is found.
 *
 * @internal Exported for testing only.
 */
export function extractConfigSection(
  template: string,
  sectionHeading: string,
): string | null {
  const lines = template.split("\n");
  const isSeparator = (line: string): boolean =>
    /^#-{3,}\s*$/.test(line.trimEnd());

  for (let i = 0; i < lines.length; i++) {
    if (!isSeparator(lines[i])) continue;
    // Look ahead for `# <heading>` then another separator that closes the
    // heading block.
    const headingLine = lines[i + 1];
    const closingSeparator = lines[i + 2];
    if (headingLine === undefined || closingSeparator === undefined) continue;
    if (!headingLine.startsWith("# ")) continue;
    if (!isSeparator(closingSeparator)) continue;
    if (headingLine.slice(2).trim() !== sectionHeading) continue;

    // Section starts at i; find the next separator block to bound it.
    let end = lines.length;
    for (let j = i + 3; j < lines.length; j++) {
      if (isSeparator(lines[j])) {
        end = j;
        break;
      }
    }
    return lines.slice(i, end).join("\n").replace(/\n+$/, "");
  }
  return null;
}

/**
 * Collect additive config.yaml sections that actually need to be appended
 * (target file exists, sentinel is absent, and section exists in bundled template).
 *
 * @internal Exported for testing only.
 */
export function collectPendingConfigSections(
  entries: ConfigSectionAdded[],
  cwd: string,
  bundledTemplates: ReadonlyMap<string, string>,
): ConfigSectionAdded[] {
  const seen = new Set<string>();
  const pending: ConfigSectionAdded[] = [];

  for (const entry of entries) {
    const dedupeKey = `${entry.file}::${entry.sentinel}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const targetPath = path.join(cwd, entry.file);
    if (!fs.existsSync(targetPath)) continue;

    let userContent: string;
    try {
      userContent = fs.readFileSync(targetPath, "utf-8");
    } catch {
      continue;
    }
    if (userContent.includes(entry.sentinel)) continue;

    const template = bundledTemplates.get(entry.file);
    if (!template) continue;
    if (!extractConfigSection(template, entry.sectionHeading)) continue;

    pending.push(entry);
  }

  return pending;
}

/**
 * Apply additive config.yaml sections introduced between two versions.
 *
 * Walks the supplied entries, dedupes by `file+sentinel`, and for each unique
 * entry: if the user file exists and lacks the sentinel, extracts the named
 * section from `templateContent` and appends it. Idempotent — re-running the
 * step on a file that already contains the sentinel is a no-op.
 *
 * @internal Exported for testing only.
 */
export function applyConfigSectionsAdded(
  entries: ConfigSectionAdded[],
  cwd: string,
  bundledTemplates: Map<string, string>,
): { appended: number } {
  const pending = collectPendingConfigSections(entries, cwd, bundledTemplates);
  let appended = 0;

  for (const entry of pending) {
    const targetPath = path.join(cwd, entry.file);
    let userContent: string;
    try {
      userContent = fs.readFileSync(targetPath, "utf-8");
    } catch {
      continue;
    }
    if (userContent.includes(entry.sentinel)) continue;

    const template = bundledTemplates.get(entry.file);
    if (!template) continue;

    const section = extractConfigSection(template, entry.sectionHeading);
    if (!section) continue;

    const separator = userContent.endsWith("\n") ? "\n" : "\n\n";
    const newContent = userContent + separator + section + "\n";
    try {
      fs.writeFileSync(targetPath, newContent);
    } catch {
      continue;
    }
    console.log(
      chalk.green(
        `  + Added config section "${entry.sectionHeading}" to ${entry.file}`,
      ),
    );
    appended++;
  }

  return { appended };
}

export function preserveExistingClaudeStatusLine(
  cwd: string,
  templates: Map<string, string>,
): void {
  const newSettingsContent = templates.get(CLAUDE_SETTINGS_PATH);
  if (!newSettingsContent) return;

  const settingsPath = path.join(cwd, CLAUDE_SETTINGS_PATH);
  if (!fs.existsSync(settingsPath)) return;

  try {
    const existingSettings = JSON.parse(
      fs.readFileSync(settingsPath, "utf-8"),
    ) as Record<string, unknown>;

    if (!Object.prototype.hasOwnProperty.call(existingSettings, "statusLine")) {
      return;
    }

    const newSettings = JSON.parse(newSettingsContent) as Record<
      string,
      unknown
    >;

    if (Object.prototype.hasOwnProperty.call(newSettings, "statusLine")) {
      return;
    }

    newSettings.statusLine = existingSettings.statusLine;
    templates.set(
      CLAUDE_SETTINGS_PATH,
      `${JSON.stringify(newSettings, null, 2)}\n`,
    );
  } catch {
    // Invalid local JSON is handled by the normal conflict path.
  }
}

export function preserveExistingConfigScalar(
  cwd: string,
  template: string,
  key: string,
  valuePattern: RegExp,
): string {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) return template;

  try {
    const existing = fs.readFileSync(configPath, "utf-8");
    const escapedKey = escapeRegExp(key);
    const keyLineRe = new RegExp(`^${escapedKey}:\\s*(.+?)\\s*$`, "m");
    const match = existing.match(keyLineRe);
    if (!match) return template;

    const rawValue = match[1].trim();
    if (!valuePattern.test(rawValue)) return template;

    const line = `${key}: ${rawValue}`;
    const commentedRe = new RegExp(`^#\\s*${escapedKey}\\s*:.*$`, "m");
    if (commentedRe.test(template)) {
      return template.replace(commentedRe, line);
    }
    return `${template.trimEnd()}\n\n${line}\n`;
  } catch {
    return template;
  }
}

export function preserveExistingRegistryConfig(
  cwd: string,
  template: string,
): string {
  const registry = loadSpecRegistryConfig(cwd);
  if (!registry) return template;
  return (
    template.trimEnd() +
    "\n\n" +
    "#-------------------------------------------------------------------------------\n" +
    "# Registry\n" +
    "#-------------------------------------------------------------------------------\n\n" +
    "# Source used to install .trellis/spec. trellis update refreshes this\n" +
    "# hash-tracked spec template while preserving local edits through the\n" +
    "# normal update conflict flow.\n" +
    "registry:\n" +
    "  spec:\n" +
    `    source: ${registry.source}\n` +
    (registry.template ? `    template: ${registry.template}\n` : "")
  );
}
