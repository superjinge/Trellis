/**
 * Template hash utilities for detecting user modifications
 *
 * Stores SHA256 hashes of template files at install time.
 * Used to determine if users have modified templates.
 *
 * Cross-platform contract:
 * - All hash dictionary keys are POSIX style (`/`), never `\`.
 * - Hashes are computed against LF-normalized content, so CRLF and LF
 *   versions of the same logical content produce the same hash.
 * - Persisted JSON uses schema `{ __version: 2, hashes: { ... } }`. Old
 *   flat-format files (no `__version`) are silently discarded; the hash
 *   set is regenerated on next init/update.
 */

import { createHash, hash as cryptoHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { DIR_NAMES, FILE_NAMES } from "../constants/paths.js";
import type { TemplateHashes } from "../types/migration.js";
import { writeFileAtomic } from "./atomic-write.js";
import { toPosix } from "./posix.js";

/** File name for storing template hashes */
const HASHES_FILE = ".template-hashes.json";

/** Current schema version for `.template-hashes.json` */
const HASHES_SCHEMA_VERSION = 2;

/** Persisted shape of the hashes file (v2). */
interface StoredHashesV2 {
  __version: number;
  hashes: TemplateHashes;
  userDeleted?: string[];
}

export type TemplateHashesLoadResult =
  | { status: "ok"; hashes: TemplateHashes; userDeleted: Set<string> }
  | { status: "missing"; hashes: TemplateHashes; userDeleted: Set<string> }
  | { status: "legacy"; hashes: TemplateHashes; userDeleted: Set<string> }
  | { status: "corrupt"; path: string; message: string }
  | {
      status: "unsupported_version";
      path: string;
      version: unknown;
      message: string;
    };

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const sha256Hex: (input: string) => string =
  typeof cryptoHash === "function"
    ? (input: string) => cryptoHash("sha256", input, "hex")
    : (input: string) =>
        createHash("sha256").update(input, "utf-8").digest("hex");

/**
 * Compute SHA256 hash of content.
 *
 * Normalizes line endings (CRLF -> LF) before hashing so that the same
 * logical content yields the same hash across platforms. Skips regex work and
 * normalized string allocation on LF-clean inputs (no `\r`).
 */
export function computeHash(content: string): string {
  const normalized = content.includes("\r")
    ? content.replace(/\r\n/g, "\n")
    : content;
  return sha256Hex(normalized);
}

/**
 * Get path to the hashes file
 */
function getHashesPath(cwd: string): string {
  return path.join(cwd, DIR_NAMES.WORKFLOW, HASHES_FILE);
}

/**
 * Normalize all keys of a hashes record to POSIX form.
 */
function normalizeHashKeys(hashes: TemplateHashes): TemplateHashes {
  const out: TemplateHashes = {};
  for (const [key, value] of Object.entries(hashes)) {
    out[toPosix(key)] = value;
  }
  return out;
}

/**
 * Load stored template hashes with explicit status classification so callers
 * can distinguish a missing/legacy file from corrupt JSON or an unsupported
 * schema version instead of silently treating failures as `{}`.
 */
export function loadHashesChecked(cwd: string): TemplateHashesLoadResult {
  const hashesPath = getHashesPath(cwd);
  let content: string;
  try {
    content = fs.readFileSync(hashesPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "missing", hashes: {}, userDeleted: new Set() };
    }
    return {
      status: "corrupt",
      path: hashesPath,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch (err) {
    return {
      status: "corrupt",
      path: hashesPath,
      message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!isJsonObject(parsed)) {
    return {
      status: "corrupt",
      path: hashesPath,
      message: "Expected a JSON object",
    };
  }

  if (!("__version" in parsed)) {
    return { status: "legacy", hashes: {}, userDeleted: new Set() };
  }

  if (parsed.__version !== HASHES_SCHEMA_VERSION) {
    return {
      status: "unsupported_version",
      path: hashesPath,
      version: parsed.__version,
      message: `Unsupported schema version ${String(parsed.__version)} (expected ${HASHES_SCHEMA_VERSION})`,
    };
  }

  if (!("hashes" in parsed) || !isJsonObject(parsed.hashes)) {
    return {
      status: "corrupt",
      path: hashesPath,
      message: "Missing or invalid 'hashes' object in v2 manifest",
    };
  }

  for (const [key, value] of Object.entries(parsed.hashes)) {
    if (typeof value !== "string") {
      return {
        status: "corrupt",
        path: hashesPath,
        message: `Invalid hash value for '${key}' (expected string)`,
      };
    }
  }

  const userDeleted = new Set<string>();
  if ("userDeleted" in parsed && parsed.userDeleted !== undefined) {
    if (
      !Array.isArray(parsed.userDeleted) ||
      parsed.userDeleted.some((entry) => typeof entry !== "string")
    ) {
      return {
        status: "corrupt",
        path: hashesPath,
        message:
          "Invalid 'userDeleted' field in v2 manifest (expected string array)",
      };
    }
    for (const entry of parsed.userDeleted) {
      userDeleted.add(toPosix(entry));
    }
  }

  return {
    status: "ok",
    hashes: normalizeHashKeys(parsed.hashes as TemplateHashes),
    userDeleted,
  };
}

/**
 * Load stored template hashes.
 *
 * Returns `{}` for: missing file, invalid JSON, unsupported version, or
 * legacy flat-format files (no `__version`). Callers that must not overwrite
 * corrupt manifests should use {@link loadHashesChecked}.
 */
export function loadHashes(cwd: string): TemplateHashes {
  const loaded = loadHashesChecked(cwd);
  return loaded.status === "ok" ||
    loaded.status === "missing" ||
    loaded.status === "legacy"
    ? loaded.hashes
    : {};
}

/**
 * Save template hashes.
 *
 * Always writes the v2 schema with POSIX-normalized keys. `userDeleted` is
 * omitted when empty so clean manifests remain `{ __version: 2, hashes }`.
 */
export function saveHashes(
  cwd: string,
  hashes: TemplateHashes,
  userDeleted?: ReadonlySet<string> | readonly string[],
): void {
  const hashesPath = getHashesPath(cwd);
  const normalizedDeleted = userDeleted
    ? [...new Set([...userDeleted].map((entry) => toPosix(entry)))].sort()
    : [];
  const payload: StoredHashesV2 =
    normalizedDeleted.length > 0
      ? {
          __version: HASHES_SCHEMA_VERSION,
          hashes: normalizeHashKeys(hashes),
          userDeleted: normalizedDeleted,
        }
      : {
          __version: HASHES_SCHEMA_VERSION,
          hashes: normalizeHashKeys(hashes),
        };
  writeFileAtomic(hashesPath, JSON.stringify(payload, null, 2));
}

function loadMutableHashes(cwd: string): {
  hashes: TemplateHashes;
  userDeleted: Set<string>;
} {
  const loaded = loadHashesChecked(cwd);
  if (loaded.status === "corrupt" || loaded.status === "unsupported_version") {
    throw new Error(`Refusing to update ${loaded.path}: ${loaded.message}`);
  }
  return {
    hashes: { ...loaded.hashes },
    userDeleted: new Set<string>(loaded.userDeleted),
  };
}

/**
 * Atomically merge newly-hashed files and prune user-deleted template entries
 * into the manifest, recording pruned paths in `userDeleted` so subsequent
 * updates continue to respect those deletions.
 *
 * Throws instead of overwriting when the existing manifest is corrupt or uses
 * an unsupported schema version.
 */
export function commitHashManifestChanges(
  cwd: string,
  filesToHash: Map<string, string>,
  prunedUserDeleted: readonly string[] = [],
): void {
  const loaded = loadMutableHashes(cwd);

  const prunedKeys = new Set(prunedUserDeleted.map((entry) => toPosix(entry)));
  const hashes: TemplateHashes = {};
  for (const [key, value] of Object.entries(loaded.hashes)) {
    if (!prunedKeys.has(key)) {
      hashes[key] = value;
    }
  }

  const userDeleted = new Set<string>(loaded.userDeleted);
  for (const key of prunedKeys) {
    userDeleted.add(key);
  }

  for (const [relativePath, content] of filesToHash) {
    const key = toPosix(relativePath);
    hashes[key] = computeHash(content);
    userDeleted.delete(key);
  }

  saveHashes(cwd, hashes, userDeleted);
}

/**
 * Update hashes for specific files
 *
 * @param cwd - Working directory
 * @param files - Map of relative paths to file contents
 */
export function updateHashes(cwd: string, files: Map<string, string>): void {
  const { hashes, userDeleted } = loadMutableHashes(cwd);

  for (const [relativePath, content] of files) {
    const key = toPosix(relativePath);
    hashes[key] = computeHash(content);
    userDeleted.delete(key);
  }

  saveHashes(cwd, hashes, userDeleted);
}

/**
 * Update hash for a single file by reading its current content
 */
export function updateHashFromFile(cwd: string, relativePath: string): void {
  const fullPath = path.join(cwd, relativePath);
  if (!fs.existsSync(fullPath)) {
    return;
  }

  const content = fs.readFileSync(fullPath, "utf-8");
  const { hashes, userDeleted } = loadMutableHashes(cwd);
  const key = toPosix(relativePath);
  hashes[key] = computeHash(content);
  userDeleted.delete(key);
  saveHashes(cwd, hashes, userDeleted);
}

/**
 * Remove hash entry for a file (e.g., after deletion)
 */
export function removeHash(cwd: string, relativePath: string): void {
  const { hashes, userDeleted } = loadMutableHashes(cwd);
  const key = toPosix(relativePath);
  const { [key]: _, ...rest } = hashes;
  saveHashes(cwd, rest, userDeleted);
}

/**
 * Rename hash entry (used after file rename)
 */
export function renameHash(
  cwd: string,
  oldPath: string,
  newPath: string,
): void {
  const { hashes, userDeleted } = loadMutableHashes(cwd);
  const oldKey = toPosix(oldPath);
  const newKey = toPosix(newPath);
  if (hashes[oldKey]) {
    const { [oldKey]: oldValue, ...rest } = hashes;
    rest[newKey] = oldValue;
    userDeleted.delete(newKey);
    saveHashes(cwd, rest, userDeleted);
  }
}

/**
 * Check if a template file has been modified by the user
 *
 * @param cwd - Working directory
 * @param relativePath - Relative path to the file
 * @param hashes - Stored template hashes
 * @returns true if file has been modified from template, false otherwise
 */
export function isTemplateModified(
  cwd: string,
  relativePath: string,
  hashes: TemplateHashes,
): boolean {
  const fullPath = path.join(cwd, relativePath);

  // If file doesn't exist, can't be modified
  if (!fs.existsSync(fullPath)) {
    return false;
  }

  // If we don't have a stored hash, assume it's modified (conservative).
  // Lookup by POSIX key — hashes loaded via loadHashes are already
  // normalized, but the caller may have built `hashes` themselves.
  const posixKey = toPosix(relativePath);
  const storedHash = hashes[posixKey] ?? hashes[relativePath];
  if (!storedHash) {
    return true;
  }

  // Compare current content hash with stored hash
  const currentContent = fs.readFileSync(fullPath, "utf-8");
  const currentHash = computeHash(currentContent);

  return currentHash !== storedHash;
}

/**
 * Check if a file matches its original template content
 * (Useful for determining if a file can be safely auto-migrated)
 *
 * @param cwd - Working directory
 * @param relativePath - Relative path to the file
 * @param originalContent - Original template content
 * @returns true if file matches original template
 */
export function matchesOriginalTemplate(
  cwd: string,
  relativePath: string,
  originalContent: string,
): boolean {
  const fullPath = path.join(cwd, relativePath);

  if (!fs.existsSync(fullPath)) {
    return false;
  }

  const currentContent = fs.readFileSync(fullPath, "utf-8");
  return currentContent === originalContent;
}

/**
 * Get modification status for multiple files
 *
 * @param cwd - Working directory
 * @param relativePaths - Array of relative paths to check
 * @param hashes - Stored template hashes
 * @returns Map of path to modification status
 */
export function getModificationStatus(
  cwd: string,
  relativePaths: string[],
  hashes: TemplateHashes,
): Map<string, boolean> {
  const result = new Map<string, boolean>();

  for (const relativePath of relativePaths) {
    result.set(relativePath, isTemplateModified(cwd, relativePath, hashes));
  }

  return result;
}

/**
 * Patterns to exclude from hash tracking (only applied to the .trellis/ walk).
 */
const EXCLUDE_FROM_HASH = [
  ".template-hashes.json", // Hash file itself
  ".version", // Version file
  ".gitignore", // Git ignore files
  ".developer", // Developer identity file
  "workspace/", // Workspace files (user data)
  "tasks/", // Task files (user data)
  ".current-task", // Current task marker (file, not directory)
  ".trellis/spec/", // User-customized spec files
  ".trellis/workflows/", // User-managed workflow variant library
  ".trellis/.runtime/", // Ephemeral runtime session & hook state
  ".backup-", // Backup directories
];

/**
 * Check if a path should be excluded from hash tracking
 */
export function shouldExcludeFromHash(relativePath: string): boolean {
  const normalizedPath = toPosix(relativePath);
  for (const pattern of EXCLUDE_FROM_HASH) {
    if (normalizedPath.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively collect all files in a directory.
 *
 * Returned paths are POSIX-normalized so they can be used directly as
 * hash dictionary keys regardless of host OS.
 */
function collectFiles(cwd: string, dir: string): string[] {
  const fullDir = path.join(cwd, dir);
  if (!fs.existsSync(fullDir)) {
    return [];
  }

  const files: string[] = [];
  const entries = fs.readdirSync(fullDir, { withFileTypes: true });

  for (const entry of entries) {
    const relativePath = path.join(dir, entry.name);

    if (shouldExcludeFromHash(relativePath)) {
      continue;
    }

    if (entry.isDirectory()) {
      files.push(...collectFiles(cwd, relativePath));
    } else if (entry.isFile()) {
      files.push(toPosix(relativePath));
    }
  }

  return files;
}

/** Options accepted by {@link initializeHashes}. */
export interface InitializeHashesOptions {
  /**
   * POSIX-style relative paths trellis actually wrote during the init run
   * (captured via `startRecordingWrites` in `file-writer.ts`). Only these
   * paths are hashed for platform/root coverage and, in merge mode, workflow
   * coverage. Other files under `.codex/` / `.claude/` / etc. are left alone,
   * even if they exist
   * on disk. Setting this to `undefined` or an empty set means "no
   * platform/root coverage this run" — historical hashes from earlier
   * runs are preserved via `merge`.
   */
  trackedPaths?: ReadonlySet<string>;
  /**
   * When true, merge `trackedPaths`-derived hashes into the EXISTING manifest
   * instead of replacing it. Used by `handleReinit` "add platform" flow so
   * previously-tracked platforms aren't wiped from the manifest when only
   * a new platform's writes are recorded. Existing `.trellis/` baselines
   * are preserved unless that path was written this run.
   * Defaults to false (replace).
   */
  merge?: boolean;
}

/**
 * Initialize template hashes after init
 *
 * The platform/root section of the manifest comes from `trackedPaths` —
 * the set of POSIX paths that `writeFile` actually wrote (or owned with
 * byte-identical content) during this init run. Avoids the historical bug
 * where a blind directory walk of `.codex/` / `.claude/` swept up
 * user-owned runtime data (chat history, session JSONLs).
 *
 * Fresh init still walks `.trellis/` recursively (with `EXCLUDE_FROM_HASH`).
 * Merge mode only hashes recorded workflow writes: re-hashing untouched
 * local edits would erase the baseline that protects them during update.
 *
 * @returns Number of files hashed in the final manifest.
 */
export function initializeHashes(
  cwd: string,
  options: InitializeHashesOptions = {},
): number {
  const { trackedPaths, merge = false } = options;
  const existing = merge
    ? loadMutableHashes(cwd)
    : { hashes: {} as TemplateHashes, userDeleted: new Set<string>() };
  const hashes: TemplateHashes = existing.hashes;
  const userDeleted = existing.userDeleted;

  // Platform + root files: hash only paths actually written this run.
  if (trackedPaths) {
    for (const relativePath of trackedPaths) {
      // `.trellis/` paths are handled below — don't double-track.
      if (relativePath.startsWith(".trellis/") || relativePath === ".trellis") {
        continue;
      }
      const fullPath = path.join(cwd, ...relativePath.split("/"));
      try {
        const content = fs.readFileSync(fullPath, "utf-8");
        const key = toPosix(relativePath);
        hashes[key] = computeHash(content);
        userDeleted.delete(key);
      } catch {
        // Skip missing or unreadable files (binary, etc.)
      }
    }
  }

  // Adding a platform must not bless customized workflow files, or adopt a
  // deliberately untracked custom workflow, as the new template baseline.
  const files = merge
    ? [...(trackedPaths ?? [])].filter(
        (relativePath) =>
          relativePath.startsWith(".trellis/") &&
          !shouldExcludeFromHash(relativePath),
      )
    : collectFiles(cwd, ".trellis");
  for (const relativePath of files) {
    const fullPath = path.join(cwd, relativePath);
    try {
      const content = fs.readFileSync(fullPath, "utf-8");
      hashes[relativePath] = computeHash(content);
      userDeleted.delete(toPosix(relativePath));
    } catch {
      // Skip files that can't be read (binary, etc.)
    }
  }

  // Backwards-compat path: when `trackedPaths` is not supplied (callers that
  // haven't been updated yet), keep tracking root-level files that exist on
  // disk. This preserves the legacy behavior for tests / scripts that don't
  // go through the new recording flow.
  if (!trackedPaths) {
    for (const relativePath of [FILE_NAMES.AGENTS]) {
      if (shouldExcludeFromHash(relativePath)) continue;
      const fullPath = path.join(cwd, relativePath);
      try {
        const content = fs.readFileSync(fullPath, "utf-8");
        const key = toPosix(relativePath);
        hashes[key] = computeHash(content);
        userDeleted.delete(key);
      } catch {
        // Skip missing or unreadable files
      }
    }
  }

  saveHashes(cwd, hashes, userDeleted);
  return Object.keys(hashes).length;
}
