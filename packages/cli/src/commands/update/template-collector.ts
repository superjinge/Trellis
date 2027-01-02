import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";

import { DIR_NAMES, FILE_NAMES, PATHS } from "../../constants/paths.js";
import type { AITool } from "../../types/ai-tools.js";
import type { TemplateHashes } from "../../types/migration.js";
import {
  computeHash,
  loadHashes,
  loadHashesChecked,
  saveHashes,
  shouldExcludeFromHash,
} from "../../utils/template-hash.js";
import { toPosix } from "../../utils/posix.js";
import { mergeTrellisGitignore } from "../../utils/gitignore-merge.js";
import {
  configYamlTemplate,
  getAllAgents,
  getAllScripts,
  gitignoreTemplate,
  workflowMdTemplate,
} from "../../templates/trellis/index.js";
import { COPILOT_INSTRUCTIONS_PATH } from "../../templates/copilot/index.js";
import {
  collectPlatformTemplates,
  getConfiguredPlatforms,
} from "../../configurators/index.js";
import { replacePythonCommandLiterals } from "../../configurators/shared.js";
import { preserveCodexAgentModelKeys } from "../../configurators/codex.js";
import {
  collectDirectoryFiles,
  downloadTemplateById,
  fetchRegistrySpecTemplates,
  parseRegistrySource,
  probeRegistryIndex,
  removeDirectory,
  type RegistrySource,
} from "../../utils/template-fetcher.js";
import { loadSpecRegistryConfig } from "../../utils/registry-config.js";
import {
  buildAgentsMdTemplate,
  buildCopilotInstructionsTemplate,
  DEFAULT_BASE_BRANCH_SCALAR_RE,
  DEFAULT_WORKFLOW_SCALAR_RE,
  isKnownUntrackedTemplate,
  isSafeUntrackedCopilotInstructionsMerge,
  loadUpdateSkipPaths,
  matchesUpdateSkipPath,
  preserveExistingClaudeStatusLine,
  preserveExistingConfigScalar,
  preserveExistingRegistryConfig,
  PROTECTED_PATHS,
  WORKFLOW_GITIGNORE_PATH,
} from "./config-and-managed.js";
import type { ChangeAnalysis, FileChange } from "./types.js";

function pathExistsOrSymlink(targetPath: string): boolean {
  if (fs.existsSync(targetPath)) {
    return true;
  }
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Detect if legacy Codex upgrade is needed.
 *
 * Old Trellis versions used `.agents/skills/` as codex's configDir.
 * New versions use `.codex/` for Codex-specific config and `.agents/skills/`
 * as a shared layer.
 *
 * Detection: Trellis-tracked hashes contain `.agents/skills/` entries
 * but `.codex/` does not exist. This avoids misclassifying repos that
 * have `.agents/skills/` from other tools (Kimi CLI, Amp, etc.).
 *
 * Returns true if upgrade is needed. Does NOT perform the upgrade —
 * caller should run configurePlatform("codex") after backup/confirm.
 */
export function needsCodexUpgrade(
  cwd: string,
  preloadedHashes?: TemplateHashes,
): boolean {
  if (fs.existsSync(path.join(cwd, ".codex"))) {
    return false;
  }

  // Legacy Codex marker: old Codex installs tracked command-as-skill files
  // under `.agents/skills/` before `.codex/` existed as a separate config dir.
  // A current or future non-Codex platform may own those paths too, so do not
  // trigger the Codex backfill when a configured non-Codex platform declares
  // the marker paths in its templates.
  const hashes = preloadedHashes ?? loadHashes(cwd);

  // Already upgraded/initialized with `.codex/` in hashes — if `.codex/` is
  // now absent on disk, the user intentionally removed it; do not re-trigger.
  if (Object.keys(hashes).some((key) => key.startsWith(".codex/"))) {
    return false;
  }

  // Antigravity workspace with `.agents/hooks.json` alongside `.agents/skills`
  // (including symlinked skills) is not a legacy Codex install.
  if (
    fs.existsSync(path.join(cwd, ".agents", "hooks.json")) &&
    pathExistsOrSymlink(path.join(cwd, ".agents", "skills"))
  ) {
    return false;
  }

  const legacyMarkers = [
    ".agents/skills/trellis-continue/SKILL.md",
    ".agents/skills/trellis-finish-work/SKILL.md",
  ];
  const hasLegacyMarker = legacyMarkers.some(
    (key) => hashes[key] !== undefined,
  );
  if (!hasLegacyMarker) {
    return false;
  }

  for (const platformId of getConfiguredPlatforms(cwd)) {
    if (platformId === "codex") {
      continue;
    }
    const platformFiles = collectPlatformTemplates(platformId);
    if (platformFiles && legacyMarkers.some((key) => platformFiles.has(key))) {
      return false;
    }
  }

  return true;
}

async function collectRegistrySpecTemplates(
  cwd: string,
): Promise<Map<string, string>> {
  const config = loadSpecRegistryConfig(cwd);
  if (!config) return new Map();

  let registry: RegistrySource;
  try {
    registry = parseRegistrySource(config.source);
  } catch (error) {
    console.log(
      chalk.yellow(
        `Warning: invalid registry.spec.source in .trellis/config.yaml: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
    return new Map();
  }

  const probe = await probeRegistryIndex(
    `${registry.rawBaseUrl}/index.json`,
    registry,
  );
  if (probe.templates.length > 0) {
    if (!config.template) {
      console.log(
        chalk.gray(
          "Registry spec update skipped: marketplace registries require registry.spec.template.",
        ),
      );
      return new Map();
    }
    const template = probe.templates.find(
      (candidate) => candidate.id === config.template,
    );
    if (!template) {
      console.log(
        chalk.yellow(
          `Warning: registry spec update skipped: template "${config.template}" was not found in registry index.`,
        ),
      );
      return new Map();
    }
    const tempRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "trellis-registry-template-"),
    );
    try {
      const result = await downloadTemplateById(
        tempRoot,
        config.template,
        "overwrite",
        template,
        registry,
        undefined,
        probe.backend,
      );
      if (!result.success) {
        console.log(
          chalk.yellow(
            `Warning: registry spec update skipped: ${result.message}`,
          ),
        );
        return new Map();
      }
      return collectDirectoryFiles(path.join(tempRoot, PATHS.SPEC), PATHS.SPEC);
    } finally {
      await removeDirectory(tempRoot);
    }
  }
  if (!probe.isNotFound) {
    console.log(
      chalk.yellow(
        `Warning: registry spec update skipped: ${
          probe.error?.message ?? "could not reach registry"
        }`,
      ),
    );
    return new Map();
  }

  const result = await fetchRegistrySpecTemplates(registry, probe.backend);
  if (!result.success) {
    console.log(
      chalk.yellow(
        `Warning: registry spec update skipped: ${result.message ?? "download failed"}`,
      ),
    );
    return new Map();
  }
  return result.files;
}

/**
 * Collect all template files that should be managed by update.
 * Only collects templates for platforms that are already configured (have directories).
 */
export async function collectTemplateFiles(
  cwd: string,
  extraPlatforms?: Set<AITool>,
  /**
   * Bypass `update.skip` when collecting templates. Enable this for breaking
   * releases so new files (e.g. `continue.md` added in 0.5.0) and template
   * updates can land even under skip-protected paths. Without this, users with
   * `.claude/commands/` in their skip list would silently miss new commands.
   * Existing user customizations are still guarded at WRITE time via the
   * "Modified by you" conflict prompt — they can skip per-file there.
   */
  bypassUpdateSkip = false,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const skipPaths = bypassUpdateSkip ? [] : loadUpdateSkipPaths(cwd);
  const platforms = getConfiguredPlatforms(cwd);
  if (extraPlatforms) {
    for (const p of extraPlatforms) {
      platforms.add(p);
    }
  }

  // Python scripts (single source of truth: getAllScripts())
  for (const [scriptPath, content] of getAllScripts()) {
    files.set(`${PATHS.SCRIPTS}/${scriptPath}`, content);
  }

  // Channel runtime agent definitions (single source of truth: getAllAgents()).
  // Backfilled by `trellis update` if missing so users who installed before the
  // bundled agents existed pick them up. Edited files take the standard
  // modified-file prompt path.
  for (const [agentFile, content] of getAllAgents()) {
    files.set(`${PATHS.AGENTS}/${agentFile}`, content);
  }

  // Configuration
  const configWithWorkflow = preserveExistingConfigScalar(
    cwd,
    configYamlTemplate,
    "default_workflow",
    DEFAULT_WORKFLOW_SCALAR_RE,
  );
  const configWithBaseBranch = preserveExistingConfigScalar(
    cwd,
    configWithWorkflow,
    "default_base_branch",
    DEFAULT_BASE_BRANCH_SCALAR_RE,
  );
  files.set(
    `${DIR_NAMES.WORKFLOW}/config.yaml`,
    preserveExistingRegistryConfig(cwd, configWithBaseBranch),
  );
  if (!matchesUpdateSkipPath(WORKFLOW_GITIGNORE_PATH, skipPaths)) {
    const gitignorePath = path.join(cwd, WORKFLOW_GITIGNORE_PATH);
    // Additive rules belong only to an ordinary project-local ignore file.
    // lstat also preserves dangling links; neither a linked workflow directory
    // nor a non-regular ignore path authorizes modifying its external target.
    const workflowStat = fs.lstatSync(path.dirname(gitignorePath), {
      throwIfNoEntry: false,
    });
    if (workflowStat?.isDirectory()) {
      const ignoreStat = fs.lstatSync(gitignorePath, {
        throwIfNoEntry: false,
      });
      if (!ignoreStat || ignoreStat.isFile()) {
        files.set(
          WORKFLOW_GITIGNORE_PATH,
          ignoreStat
            ? mergeTrellisGitignore(fs.readFileSync(gitignorePath, "utf-8"))
            : gitignoreTemplate,
        );
      }
    }
  }
  // workflow.md is included here because it is runtime-parsed by
  // get_context.py and shared hooks. Keep it on the normal template update
  // path: if the installed file still matches the tracked hash, update the
  // whole file. If the user edited it, the standard modified-file prompt /
  // --force behavior applies. Partial tag-block merging is unsafe because
  // platform routing markers outside [workflow-state:*] blocks are also
  // script-consumed.
  files.set(`${DIR_NAMES.WORKFLOW}/workflow.md`, workflowMdTemplate);
  // workspace/index.md stays excluded — it's runtime-appended by add_session.py
  // (journal index) and has no script-parsed structure.
  files.set(FILE_NAMES.AGENTS, buildAgentsMdTemplate(cwd));

  // Platform-specific templates (only for configured platforms)
  for (const platformId of platforms) {
    const platformFiles = collectPlatformTemplates(platformId);
    if (platformFiles) {
      for (const [filePath, content] of platformFiles) {
        files.set(filePath, content);
      }
      if (platformId === "copilot") {
        files.set(
          COPILOT_INSTRUCTIONS_PATH,
          buildCopilotInstructionsTemplate(cwd),
        );
      }
    }
  }

  // Users configure sub-agent models by editing `model` /
  // `model_reasoning_effort` directly on the generated agent tomls. Preserve
  // those two keys from the on-disk files into the freshly rendered desired
  // content so a project whose only local edit is these keys is not flagged
  // as a modified-file conflict by the hash comparison below.
  if (platforms.has("codex")) {
    preserveCodexAgentModelKeys(cwd, files);
  }

  preserveExistingClaudeStatusLine(cwd, files);

  for (const [filePath, content] of await collectRegistrySpecTemplates(cwd)) {
    files.set(filePath, content);
  }

  // Apply update.skip from config.yaml (unless bypassed for breaking release)
  if (skipPaths.length > 0) {
    for (const [filePath] of [...files]) {
      if (matchesUpdateSkipPath(filePath, skipPaths)) {
        files.delete(filePath);
      }
    }
  }

  // Apply python3→python replacement for Windows consistency with init-time writes
  for (const [filePath, content] of files) {
    // Ignore patterns and user comments are not executable command text.
    if (filePath !== WORKFLOW_GITIGNORE_PATH) {
      files.set(filePath, replacePythonCommandLiterals(content));
    }
  }

  return files;
}

/**
 * Resolve a target path to its canonical physical path even when trailing
 * directories/files do not exist yet, by calling `fs.realpathSync` on the
 * deepest existing ancestor and re-attaching the non-existent suffix.
 */
export function resolveCanonicalPath(targetPath: string): string {
  let current = path.resolve(targetPath);
  const suffix: string[] = [];

  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }

  let realBase = current;
  try {
    realBase = fs.realpathSync(current);
  } catch {
    // Fall back to lexical resolved base if realpath fails (e.g. dangling link).
  }

  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

/**
 * Deduplicate template targets that map to the same canonical physical file
 * through a directory/file symlink (for example `.agents/skills -> ../.cursor/skills`).
 *
 * When multiple template entries share one physical path, keeps the canonical
 * owner (preferring non-symlinked path, then tracked hash presence, then order)
 * so `trellis update` does not compare and write `.new` conflicts against an
 * alias of the file it already owns.
 */
export function deduplicateSymlinkAliasTemplates(
  cwd: string,
  templates: Map<string, string>,
  hashes: TemplateHashes,
): {
  templates: Map<string, string>;
  skippedAliases: { aliasPath: string; canonicalPath: string }[];
} {
  interface Candidate {
    relativePath: string;
    content: string;
    isCanonicalDir: boolean;
    hasStoredHash: boolean;
  }

  const groups = new Map<string, Candidate[]>();
  const resolvedCwd = resolveCanonicalPath(cwd);
  const dirCache = new Map<string, string>();
  const resolveCachedDir = (dirPath: string): string => {
    const cached = dirCache.get(dirPath);
    if (cached !== undefined) {
      return cached;
    }
    const resolved = resolveCanonicalPath(dirPath);
    dirCache.set(dirPath, resolved);
    return resolved;
  };

  for (const [relativePath, content] of templates) {
    const fullPath = path.join(cwd, relativePath);
    const entryStat = fs.lstatSync(fullPath, { throwIfNoEntry: false });
    const canonicalFull = entryStat?.isSymbolicLink()
      ? resolveCanonicalPath(fullPath)
      : path.join(resolveCachedDir(path.dirname(fullPath)), path.basename(fullPath));
    const lexicalUnderCanonicalCwd = path.resolve(resolvedCwd, relativePath);
    const key = canonicalFull;
    const list = groups.get(key) ?? [];
    list.push({
      relativePath,
      content,
      isCanonicalDir: lexicalUnderCanonicalCwd === canonicalFull,
      hasStoredHash: hashes[toPosix(relativePath)] !== undefined,
    });
    groups.set(key, list);
  }

  const deduplicated = new Map<string, string>();
  const skippedAliases: { aliasPath: string; canonicalPath: string }[] = [];

  for (const candidates of groups.values()) {
    if (candidates.length === 1) {
      const only = candidates[0];
      deduplicated.set(only.relativePath, only.content);
      continue;
    }

    const sorted = [...candidates].sort((a, b) => {
      if (a.isCanonicalDir !== b.isCanonicalDir) {
        return a.isCanonicalDir ? -1 : 1;
      }
      if (a.hasStoredHash !== b.hasStoredHash) {
        return a.hasStoredHash ? -1 : 1;
      }
      return 0;
    });

    const winner = sorted[0];
    deduplicated.set(winner.relativePath, winner.content);
    for (const loser of sorted.slice(1)) {
      skippedAliases.push({
        aliasPath: loser.relativePath,
        canonicalPath: winner.relativePath,
      });
    }
  }

  return { templates: deduplicated, skippedAliases };
}

/**
 * Remove stale manifest hash entries for symlinked alias paths whose physical
 * target is already owned by a canonical template path.
 */
export function pruneStaleAliasHashes(
  cwd: string,
  skippedAliases: { aliasPath: string; canonicalPath: string }[],
): string[] {
  if (skippedAliases.length === 0) return [];
  const loaded = loadHashesChecked(cwd);
  if (loaded.status === "corrupt" || loaded.status === "unsupported_version") {
    throw new Error(`Refusing to update ${loaded.path}: ${loaded.message}`);
  }
  const currentHashes = loaded.hashes;
  const aliasKeys = new Set(skippedAliases.map((a) => toPosix(a.aliasPath)));
  const removed: string[] = [];
  const nextHashes: TemplateHashes = {};

  for (const [key, value] of Object.entries(currentHashes)) {
    if (aliasKeys.has(key)) {
      removed.push(key);
    } else {
      nextHashes[key] = value;
    }
  }

  if (removed.length > 0) {
    saveHashes(cwd, nextHashes, loaded.userDeleted);
  }
  return removed;
}

/**
 * Analyze changes between current files and templates
 *
 * Uses hash tracking to distinguish between:
 * - User didn't modify + template same = skip (unchangedFiles)
 * - User didn't modify + template updated = auto-update (autoUpdateFiles)
 * - User modified = needs confirmation (changedFiles)
 */
export function analyzeChanges(
  cwd: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
  userDeleted?: ReadonlySet<string>,
): ChangeAnalysis {
  const result: ChangeAnalysis = {
    newFiles: [],
    unchangedFiles: [],
    autoUpdateFiles: [],
    changedFiles: [],
    userDeletedFiles: [],
    protectedPaths: PROTECTED_PATHS,
  };

  for (const [relativePath, newContent] of templates) {
    const fullPath = path.join(cwd, relativePath);
    let existingContent: string | undefined;
    try {
      existingContent = fs.readFileSync(fullPath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const change: FileChange = {
      path: fullPath,
      relativePath,
      newContent,
      status: "new",
    };

    if (existingContent === undefined) {
      const posixKey = toPosix(relativePath);
      const storedHash = hashes[posixKey] ?? hashes[relativePath];
      if (storedHash !== undefined || userDeleted?.has(posixKey)) {
        // Previously installed but user deleted — respect deletion
        result.userDeletedFiles.push(change);
      } else {
        change.status = "new";
        result.newFiles.push(change);
      }
    } else {
      if (existingContent === newContent) {
        // Content same as template - already up to date
        change.status = "unchanged";
        result.unchangedFiles.push(change);
      } else {
        // Content differs - check if user modified or template updated
        const storedHash = hashes[relativePath];
        const currentHash = computeHash(existingContent);

        if (
          (relativePath === WORKFLOW_GITIGNORE_PATH &&
            newContent === mergeTrellisGitignore(existingContent)) ||
          (storedHash && storedHash === currentHash) ||
          (!storedHash &&
            isKnownUntrackedTemplate(relativePath, existingContent)) ||
          (!storedHash &&
            isSafeUntrackedCopilotInstructionsMerge(
              relativePath,
              existingContent,
              newContent,
            ))
        ) {
          // Either the tracked hash matches, or this is a known pristine template
          // from before the path was hash-tracked. Safe to auto-update.
          change.status = "changed";
          result.autoUpdateFiles.push(change);
        } else {
          // Hash differs (or no stored hash) - user modified the file
          // Needs confirmation
          change.status = "changed";
          result.changedFiles.push(change);
        }
      }
    }
  }

  return result;
}

/**
 * Receipt entries that are wrong or missing for a file that is already
 * byte-identical to its template.
 *
 * Nothing else repairs these. `analyzeChanges` classifies such a file
 * `unchanged`, and the write-back draws only from `newFiles`,
 * `autoUpdateFiles` and overwritten `changedFiles` — so a poisoned or absent
 * entry beside a pristine file survives every subsequent `trellis update`,
 * however many times it is run. Identical template content across versions is
 * not what saves such an entry from going stale; it is precisely what freezes
 * it, because the file never leaves the `unchanged` bucket.
 *
 * Recording the template's hash here cannot bless a local edit. Membership in
 * `unchangedFiles` means the file on disk already *is* the template, byte for
 * byte, so the value written is the one a correct receipt would already hold.
 * A genuinely customized file differs from its template, lands in
 * `changedFiles`, and is never seen by this function.
 *
 * That also leaves the mixed-ownership paths — `AGENTS.md`,
 * `.github/copilot-instructions.md`, `.trellis/config.yaml` — free to differ
 * from their recorded hash, which for them is the correct state: once the
 * repository has appended its own content they are no longer `unchanged`.
 */
export function collectUnchangedFileHashRepairs(
  changes: ChangeAnalysis,
  hashes: TemplateHashes,
): Map<string, string> {
  const files = new Map<string, string>();

  for (const file of changes.unchangedFiles) {
    const key = toPosix(file.relativePath);
    const recorded = hashes[key];

    if (recorded === undefined) {
      // A missing entry is only an omission for a path the receipt is meant
      // to carry. `EXCLUDE_FROM_HASH` holds paths deliberately left out —
      // `.trellis/.gitignore` among them — and adding those here would put
      // this path in disagreement with `initializeHashes` about what the
      // receipt tracks at all.
      if (!shouldExcludeFromHash(key)) {
        files.set(key, file.newContent);
      }
      continue;
    }

    // An entry that already exists and disagrees with the file is repaired
    // whatever the path: a wrong value is strictly worse than an absent one,
    // because it reads as a real local modification.
    if (recorded !== computeHash(file.newContent)) {
      files.set(key, file.newContent);
    }
  }

  return files;
}

/**
 * Print change summary
 */
export function printChangeSummary(changes: ChangeAnalysis): void {
  console.log("\nScanning for changes...\n");

  if (changes.newFiles.length > 0) {
    console.log(chalk.green("  New files (will add):"));
    for (const file of changes.newFiles) {
      console.log(chalk.green(`    + ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.autoUpdateFiles.length > 0) {
    console.log(chalk.cyan("  Template updated (will auto-update):"));
    for (const file of changes.autoUpdateFiles) {
      console.log(chalk.cyan(`    ↑ ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.unchangedFiles.length > 0) {
    console.log(chalk.gray("  Unchanged files (will skip):"));
    for (const file of changes.unchangedFiles.slice(0, 5)) {
      console.log(chalk.gray(`    ○ ${file.relativePath}`));
    }
    if (changes.unchangedFiles.length > 5) {
      console.log(
        chalk.gray(`    ... and ${changes.unchangedFiles.length - 5} more`),
      );
    }
    console.log("");
  }

  if (changes.changedFiles.length > 0) {
    console.log(chalk.yellow("  Modified by you (need your decision):"));
    for (const file of changes.changedFiles) {
      console.log(chalk.yellow(`    ? ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.userDeletedFiles.length > 0) {
    console.log(chalk.gray("  Deleted by you (preserved):"));
    for (const file of changes.userDeletedFiles) {
      console.log(chalk.gray(`    \u2715 ${file.relativePath}`));
    }
    console.log("");
  }

  // Only show protected paths that actually exist
  const existingProtectedPaths = changes.protectedPaths.filter((p) => {
    const fullPath = path.join(process.cwd(), p);
    return fs.existsSync(fullPath);
  });

  if (existingProtectedPaths.length > 0) {
    console.log(chalk.gray("  User data (preserved):"));
    for (const protectedPath of existingProtectedPaths) {
      console.log(chalk.gray(`    ○ ${protectedPath}/`));
    }
    console.log("");
  }
}
