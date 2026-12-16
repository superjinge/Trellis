/**
 * Shadowed legacy Antigravity skill cleanup (`.agent/skills/trellis-*` -> `.agents/skills/trellis-*`).
 */

import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";

import type { TemplateHashes } from "../types/migration.js";
import { cleanupEmptyDirs } from "../utils/managed-paths.js";
import { toPosix } from "../utils/posix.js";
import {
  isTemplateModified,
  loadHashes,
  saveHashes,
} from "../utils/template-hash.js";

/** Classified shadowed legacy Antigravity skill directory under `.agent/skills/`. */
export interface ShadowedLegacySkillClassified {
  skillName: string;
  relativeDir: string;
  action: "delete" | "skip-modified" | "skip-update-skip";
  /** True when the legacy directory contained untracked files matching canonical Trellis sub-paths. */
  hasUntrackedFiles?: boolean;
}

function walkRegularFiles(dirPath: string): string[] {
  const files: string[] = [];
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

/**
 * Collect legacy Trellis skill directories under `.agent/skills/trellis-*`
 * that shadow canonical shared skills under `.agents/skills/trellis-*`.
 *
 * Safety invariants:
 * - Only runs when `templates` actively manages `.agents/skills/trellis-*`.
 * - Never touches non-Trellis custom skills inside `.agent/skills/`.
 * - Never follows symlinks (skips if `.agent/skills` or a skill dir is a symlink,
 *   or resolves to the same realpath as `.agents/skills`).
 * - Respects `update.skip`.
 * - Skips any skill directory containing user-modified tracked files or
 *   unrecognized extra files (ignoring `.DS_Store`).
 *
 * @internal Exported for testing only
 */
export function collectShadowedLegacyAntigravitySkills(
  cwd: string,
  templates: ReadonlyMap<string, string>,
  hashes: TemplateHashes,
  skipPaths: string[],
): ShadowedLegacySkillClassified[] {
  const managedSkillFiles = new Map<string, Set<string>>();
  const sharedPrefix = ".agents/skills/";

  for (const key of templates.keys()) {
    if (!key.startsWith(sharedPrefix)) continue;
    const rest = key.slice(sharedPrefix.length);
    const slashIdx = rest.indexOf("/");
    if (slashIdx <= 0) continue;
    const skillName = rest.slice(0, slashIdx);
    if (!skillName.startsWith("trellis-")) continue;
    const subPath = rest.slice(slashIdx + 1);
    let set = managedSkillFiles.get(skillName);
    if (!set) {
      set = new Set<string>();
      managedSkillFiles.set(skillName, set);
    }
    set.add(subPath);
  }

  if (managedSkillFiles.size === 0) return [];

  const legacyRoot = path.join(cwd, ".agent", "skills");
  let legacyRootStat: fs.Stats;
  try {
    legacyRootStat = fs.lstatSync(legacyRoot);
  } catch {
    return [];
  }
  if (legacyRootStat.isSymbolicLink() || !legacyRootStat.isDirectory()) {
    return [];
  }

  // Guard against aliasing `.agent/skills` and `.agents/skills` to the same directory.
  const sharedRoot = path.join(cwd, ".agents", "skills");
  try {
    if (
      fs.existsSync(sharedRoot) &&
      fs.realpathSync(legacyRoot) === fs.realpathSync(sharedRoot)
    ) {
      return [];
    }
  } catch {
    // Ignore realpath failure on dangling symlink; proceed safely.
  }

  // Also clean up the legacy typo directory if `trellis-spec-bootstrap` is managed.
  const candidateNames = Array.from(managedSkillFiles.keys()).sort();
  if (managedSkillFiles.has("trellis-spec-bootstrap")) {
    candidateNames.push("trellis-spec-bootstarp");
  }

  const results: ShadowedLegacySkillClassified[] = [];

  for (const skillName of candidateNames) {
    const relativeDir = `.agent/skills/${skillName}`;
    const fullDir = path.join(cwd, ".agent", "skills", skillName);

    let dirStat: fs.Stats;
    try {
      dirStat = fs.lstatSync(fullDir);
    } catch {
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      continue;
    }

    const isSkipped = skipPaths.some((skip) => {
      const norm = toPosix(skip).replace(/\/+$/, "");
      if (!norm) return false;
      return (
        relativeDir === norm ||
        relativeDir.startsWith(`${norm}/`) ||
        norm.startsWith(`${relativeDir}/`)
      );
    });
    if (isSkipped) {
      results.push({ skillName, relativeDir, action: "skip-update-skip" });
      continue;
    }

    const canonicalName =
      skillName === "trellis-spec-bootstarp"
        ? "trellis-spec-bootstrap"
        : skillName;
    const expectedSubPaths =
      managedSkillFiles.get(canonicalName) ?? new Set<string>();

    const files = walkRegularFiles(fullDir);
    let hasUserModification = false;
    let hasUntrackedFiles = false;

    for (const fullPath of files) {
      const relativePath = toPosix(path.relative(cwd, fullPath));
      if (path.posix.basename(relativePath) === ".DS_Store") continue;

      const subPath = relativePath.slice(relativeDir.length + 1);
      const isTracked = hashes[relativePath] !== undefined;

      if (isTracked) {
        if (isTemplateModified(cwd, relativePath, hashes)) {
          hasUserModification = true;
          break;
        }
        continue;
      }

      if (!expectedSubPaths.has(subPath)) {
        hasUserModification = true;
        break;
      }
      hasUntrackedFiles = true;
    }

    results.push({
      skillName,
      relativeDir,
      action: hasUserModification ? "skip-modified" : "delete",
      hasUntrackedFiles,
    });
  }

  return results;
}

/**
 * Print summary for shadowed legacy `.agent/skills/trellis-*` cleanup.
 */
export function printShadowedLegacySkillsSummary(
  classified: ShadowedLegacySkillClassified[],
): void {
  const toDelete = classified.filter((c) => c.action === "delete");
  const modified = classified.filter((c) => c.action === "skip-modified");
  const updateSkip = classified.filter((c) => c.action === "skip-update-skip");

  if (
    toDelete.length === 0 &&
    modified.length === 0 &&
    updateSkip.length === 0
  ) {
    return;
  }

  console.log(
    chalk.cyan(
      "  Shadowed legacy Antigravity skills cleanup (.agent/skills/ → .agents/skills/):",
    ),
  );

  for (const c of toDelete) {
    const targetName =
      c.skillName === "trellis-spec-bootstarp"
        ? "trellis-spec-bootstrap"
        : c.skillName;
    const note = c.hasUntrackedFiles
      ? " (legacy untracked bundled copy; backed up in .trellis/.backup-* before removal)"
      : ` (superseded by .agents/skills/${targetName}/)`;
    console.log(chalk.green(`    ✕ ${c.relativeDir}/${note}`));
  }

  for (const c of modified) {
    console.log(
      chalk.yellow(
        `    ? ${c.relativeDir}/ (contains modified or custom files, skipped — merge into .agents/skills/ manually)`,
      ),
    );
  }

  for (const c of updateSkip) {
    console.log(chalk.gray(`    ○ ${c.relativeDir}/ (skipped, update.skip)`));
  }

  console.log("");
}

/**
 * Remove shadowed legacy `.agent/skills/trellis-*` directories, prune their
 * stale entries from `.template-hashes.json`, and remove `.agent/skills/` only
 * if it becomes completely empty.
 *
 * @internal Exported for testing only
 */
export function executeShadowedLegacySkillDeletes(
  classified: ShadowedLegacySkillClassified[],
  cwd: string,
): number {
  const toDelete = classified.filter((c) => c.action === "delete");
  if (toDelete.length === 0) return 0;

  let deleted = 0;
  const removedPrefixes: string[] = [];

  for (const c of toDelete) {
    const fullDir = path.join(cwd, c.relativeDir);
    try {
      const stat = fs.lstatSync(fullDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      fs.rmSync(fullDir, { recursive: true, force: true });
      removedPrefixes.push(`${c.relativeDir}/`);
      deleted++;
    } catch {
      // Directory may have been removed between classify and execute
    }
  }

  if (removedPrefixes.length > 0) {
    const currentHashes = loadHashes(cwd);
    let pruned = false;
    const nextHashes: TemplateHashes = {};
    for (const [key, val] of Object.entries(currentHashes)) {
      if (removedPrefixes.some((prefix) => key.startsWith(prefix))) {
        pruned = true;
        continue;
      }
      nextHashes[key] = val;
    }
    if (pruned) {
      saveHashes(cwd, nextHashes);
    }
    cleanupEmptyDirs(cwd, ".agent/skills");
  }

  return deleted;
}
