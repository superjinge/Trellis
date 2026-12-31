/**
 * Shadowed legacy skill cleanup (`.agent/skills/trellis-*` and
 * `.pi/skills/trellis-*` -> `.agents/skills/trellis-*`).
 */

import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";

import type { TemplateHashes } from "../types/migration.js";
import { cleanupEmptyDirs } from "../utils/managed-paths.js";
import { toPosix } from "../utils/posix.js";
import {
  isTemplateModified,
  loadHashesChecked,
  saveHashes,
} from "../utils/template-hash.js";

interface ShadowedLegacySkillRoot {
  legacyRoot: string;
  legacyTypos?: Readonly<Record<string, string>>;
}

const SHADOWED_LEGACY_SKILL_ROOTS: readonly ShadowedLegacySkillRoot[] = [
  {
    legacyRoot: ".agent/skills",
    legacyTypos: { "trellis-spec-bootstarp": "trellis-spec-bootstrap" },
  },
  {
    legacyRoot: ".pi/skills",
  },
];

/** Classified shadowed legacy skill directory under a retired skills root. */
export interface ShadowedLegacySkillClassified {
  legacyRoot: string;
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
 * Collect legacy Trellis skill directories under retired roots
 * (`.agent/skills/trellis-*`, `.pi/skills/trellis-*`) that shadow canonical
 * shared skills under `.agents/skills/trellis-*`.
 *
 * Safety invariants:
 * - Only runs when `templates` actively manages `.agents/skills/trellis-*`.
 * - Never touches non-Trellis custom skills inside a legacy root.
 * - Never follows symlinks (skips if a legacy root or skill dir is a symlink,
 *   or resolves to the same realpath as `.agents/skills`).
 * - Respects `update.skip`.
 * - Skips any skill directory containing user-modified tracked files or
 *   unrecognized extra files (ignoring `.DS_Store`).
 *
 * @internal Exported for testing only
 */
export function collectShadowedLegacySkills(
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

  const sharedRoot = path.join(cwd, ".agents", "skills");
  let sharedRealPath: string | null = null;
  try {
    if (fs.existsSync(sharedRoot)) {
      sharedRealPath = fs.realpathSync(sharedRoot);
    }
  } catch {
    // Ignore realpath failure on dangling symlink; proceed safely.
  }

  const baseCandidates = Array.from(managedSkillFiles.keys()).sort();
  const results: ShadowedLegacySkillClassified[] = [];

  for (const spec of SHADOWED_LEGACY_SKILL_ROOTS) {
    const legacyRootDir = path.join(cwd, ...spec.legacyRoot.split("/"));
    let legacyRootStat: fs.Stats;
    try {
      legacyRootStat = fs.lstatSync(legacyRootDir);
    } catch {
      continue;
    }
    if (legacyRootStat.isSymbolicLink() || !legacyRootStat.isDirectory()) {
      continue;
    }

    // Guard against aliasing a legacy root and `.agents/skills` to the same directory.
    if (sharedRealPath !== null) {
      try {
        if (fs.realpathSync(legacyRootDir) === sharedRealPath) {
          continue;
        }
      } catch {
        // Ignore realpath failure on dangling symlink; proceed safely.
      }
    }

    const typoMap = spec.legacyTypos ?? {};
    const candidateNames = [...baseCandidates];
    for (const [typoName, canonicalName] of Object.entries(typoMap)) {
      if (managedSkillFiles.has(canonicalName)) {
        candidateNames.push(typoName);
      }
    }

    for (const skillName of candidateNames) {
      const relativeDir = `${spec.legacyRoot}/${skillName}`;
      const fullDir = path.join(legacyRootDir, skillName);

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
        results.push({
          legacyRoot: spec.legacyRoot,
          skillName,
          relativeDir,
          action: "skip-update-skip",
        });
        continue;
      }

      const canonicalName = typoMap[skillName] ?? skillName;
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
        legacyRoot: spec.legacyRoot,
        skillName,
        relativeDir,
        action: hasUserModification ? "skip-modified" : "delete",
        hasUntrackedFiles,
      });
    }
  }

  return results;
}

/**
 * Print summary for shadowed legacy skills cleanup, grouped by legacy root.
 */
export function printShadowedLegacySkillsSummary(
  classified: ShadowedLegacySkillClassified[],
): void {
  if (classified.length === 0) return;

  for (const spec of SHADOWED_LEGACY_SKILL_ROOTS) {
    const group = classified.filter((c) => c.legacyRoot === spec.legacyRoot);
    if (group.length === 0) continue;

    const toDelete = group.filter((c) => c.action === "delete");
    const modified = group.filter((c) => c.action === "skip-modified");
    const updateSkip = group.filter((c) => c.action === "skip-update-skip");
    const typoMap = spec.legacyTypos ?? {};

    console.log(
      chalk.cyan(
        `  Shadowed legacy skills cleanup (${spec.legacyRoot}/ → .agents/skills/):`,
      ),
    );

    for (const c of toDelete) {
      const targetName = typoMap[c.skillName] ?? c.skillName;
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
}

/**
 * Remove shadowed legacy skill directories, prune their stale entries from
 * `.template-hashes.json`, and remove each touched legacy root only if it
 * becomes completely empty.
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
  const touchedRoots = new Set<string>();

  for (const c of toDelete) {
    const fullDir = path.join(cwd, c.relativeDir);
    try {
      const stat = fs.lstatSync(fullDir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      fs.rmSync(fullDir, { recursive: true, force: true });
      removedPrefixes.push(`${c.relativeDir}/`);
      touchedRoots.add(c.legacyRoot);
      deleted++;
    } catch {
      // Directory may have been removed between classify and execute
    }
  }

  if (removedPrefixes.length > 0) {
    const loaded = loadHashesChecked(cwd);
    if (
      loaded.status === "corrupt" ||
      loaded.status === "unsupported_version"
    ) {
      throw new Error(`Refusing to update ${loaded.path}: ${loaded.message}`);
    }
    const currentHashes = loaded.hashes;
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
      saveHashes(cwd, nextHashes, loaded.userDeleted);
    }
    for (const legacyRoot of touchedRoots) {
      cleanupEmptyDirs(cwd, legacyRoot);
    }
  }

  return deleted;
}
