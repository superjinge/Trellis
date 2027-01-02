import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import chalk from "chalk";
import inquirer from "inquirer";

import { writeFileAtomic } from "./atomic-write.js";
import { toPosix } from "./posix.js";

/**
 * Default bounded concurrency for async template/backup file I/O.
 * Saturates NVMe queue depth without risking EMFILE.
 */
export function getDefaultIoConcurrency(): number {
  const parallelism =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.min(16, Math.max(4, parallelism * 2));
}

/**
 * Run `fn` over `items` with bounded concurrency, preserving input order in
 * the returned array. Stops starting new items after the first failure, waits
 * for in-flight workers to settle so no writes leak past rejection, and
 * rethrows the first error.
 */
export async function runWithConcurrency<T, R>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<R>,
  concurrency = getDefaultIoConcurrency(),
): Promise<R[]> {
  const len = items.length;
  if (len === 0) {
    return [];
  }
  const results = new Array<R>(len);
  const effectiveConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : getDefaultIoConcurrency();
  const workerCount = Math.min(len, effectiveConcurrency);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown;

  const worker = async (): Promise<void> => {
    while (!hasError) {
      const idx = nextIndex++;
      if (idx >= len) {
        return;
      }
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, worker));
  if (hasError) {
    throw firstError;
  }
  return results;
}

export type WriteMode = "ask" | "force" | "skip" | "append";

export interface WriteOptions {
  mode: WriteMode;
}

interface PromptAnswer {
  action: string;
}

// Global write mode (set from CLI options)
let globalWriteMode: WriteMode = "ask";

export function setWriteMode(mode: WriteMode): void {
  globalWriteMode = mode;
}

export function getWriteMode(): WriteMode {
  return globalWriteMode;
}

// ---------------------------------------------------------------------------
// Write recording
//
// `trellis init` uses recording to capture exactly which files were actually
// written this run (vs skipped because they already existed). The captured
// set is what `.template-hashes.json` should contain — NOT a blind directory
// walk of `.codex/` / `.claude/` / etc, which would include user-owned files
// that pre-dated init. See `pruneOrphanManifestKeys` for the self-heal side
// of the same contract.
// ---------------------------------------------------------------------------

/** Stack of active write-recording frames so nested scopes never clobber outer callers. */
const recorderStack: { sink: Set<string>; root: string }[] = [];

/**
 * Begin recording every write into the returned Set. Frames nest safely:
 * `stopRecordingWrites` pops only the top frame, restoring any outer recorder.
 * POSIX relative paths (relative to `cwd`) are stored, matching
 * `.template-hashes.json` keys.
 */
export function startRecordingWrites(cwd: string): Set<string> {
  const sink = new Set<string>();
  recorderStack.push({ sink, root: cwd });
  return sink;
}

/** End the innermost recording scope (no-op if none is active). */
export function stopRecordingWrites(): void {
  recorderStack.pop();
}

/** Run `fn` with `globalWriteMode` temporarily set, restoring it in `finally`. */
export async function withWriteMode<T>(
  mode: WriteMode,
  fn: () => Promise<T>,
): Promise<T> {
  const previousMode = globalWriteMode;
  globalWriteMode = mode;
  try {
    return await fn();
  } finally {
    globalWriteMode = previousMode;
  }
}

/** Run `fn` inside an optional temporary write mode and/or recording scope. */
export async function withWriteScope<T>(
  options: { mode?: WriteMode; recordRoot?: string },
  fn: () => Promise<T>,
): Promise<{ result: T; recorded?: Set<string> }> {
  const previousMode = globalWriteMode;
  if (options.mode !== undefined) {
    globalWriteMode = options.mode;
  }
  const recorded =
    options.recordRoot !== undefined
      ? startRecordingWrites(options.recordRoot)
      : undefined;
  try {
    const result = await fn();
    return recorded !== undefined ? { result, recorded } : { result };
  } finally {
    if (options.recordRoot !== undefined) {
      stopRecordingWrites();
    }
    if (options.mode !== undefined) {
      globalWriteMode = previousMode;
    }
  }
}

/** Record a successful write. Called internally by `writeFile`. */
function recordWrite(absPath: string): void {
  const active = recorderStack[recorderStack.length - 1];
  if (!active) return;
  const rel = path.relative(active.root, absPath);
  // Defensive: skip writes outside cwd (no meaningful manifest key).
  if (rel.startsWith("..") || path.isAbsolute(rel)) return;
  active.sink.add(toPosix(rel));
}

/**
 * Get relative path from cwd for display
 */
function getRelativePath(filePath: string): string {
  const cwd = process.cwd();
  const relativePath = path.relative(cwd, filePath);
  return relativePath || path.basename(filePath);
}

/**
 * Append content to file
 */
function appendToFile(
  filePath: string,
  content: string,
  options?: { executable?: boolean },
): void {
  const existingContent = fs.readFileSync(filePath, "utf-8");
  const newContent = existingContent.endsWith("\n")
    ? existingContent + content
    : existingContent + "\n" + content;
  writeFileAtomic(filePath, newContent);
  if (options?.executable) {
    fs.chmodSync(filePath, "755");
  }
}

/**
 * Write file with conflict handling
 * - If file doesn't exist: write directly
 * - If file exists and content is identical: skip silently
 * - If file exists and mode is 'force': overwrite
 * - If file exists and mode is 'skip': skip
 * - If file exists and mode is 'append': append to end
 * - If file exists and mode is 'ask': prompt user
 *
 * Uses synchronous atomic FS operations (without a redundant `existsSync`
 * stat) so sequential callers like `trellis init` avoid per-file libuv
 * thread-pool round-trip latency.
 */
export async function writeFile(
  filePath: string,
  content: string,
  options?: { executable?: boolean },
): Promise<boolean> {
  const displayPath = getRelativePath(filePath);
  let existingContent: string;
  try {
    existingContent = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      // File doesn't exist, write directly
      writeFileAtomic(filePath, content);
      if (options?.executable) {
        fs.chmodSync(filePath, "755");
      }
      recordWrite(filePath);
      return true;
    }
    throw err;
  }

  // File exists, check if content is identical
  if (existingContent === content) {
    // Content identical, but no disk write happened. Do not record it for
    // init-time manifests: pre-existing user files can legitimately be
    // byte-identical to a Trellis template and still not be Trellis-owned.
    return false;
  }

  // File exists with different content, handle based on mode.
  // Non-TTY (CI, pipes, scripted runs): never prompt — fall back to skip
  // rather than crash with ERR_USE_AFTER_CLOSE if a CLI flag forgot to call
  // setWriteMode. Layer-level safety net for the init.ts mapping.
  const mode =
    globalWriteMode === "ask" && !process.stdin.isTTY
      ? "skip"
      : globalWriteMode;

  if (mode === "force") {
    writeFileAtomic(filePath, content);
    if (options?.executable) {
      fs.chmodSync(filePath, "755");
    }
    console.log(chalk.yellow(`  ↻ Overwritten: ${displayPath}`));
    recordWrite(filePath);
    return true;
  }

  if (mode === "skip") {
    console.log(chalk.gray(`  ○ Skipped: ${displayPath} (already exists)`));
    // Skipped: trellis did NOT write this file — caller should not track it
    // in the manifest. This is the AGENTS.md skip-existing case.
    return false;
  }

  if (mode === "append") {
    appendToFile(filePath, content, options);
    console.log(chalk.blue(`  + Appended: ${displayPath}`));
    // Append: trellis added trellis content to a user-owned file. Tracking
    // is risky here (uninstall would unlink the whole file), so we do NOT
    // record appended files. Users on `--append` get a fresh manifest miss
    // on next update; that's the safer default.
    return true;
  }

  // mode === 'ask': Interactive prompt
  const { action } = await inquirer.prompt<PromptAnswer>([
    {
      type: "list",
      name: "action",
      message: `File "${displayPath}" already exists. What would you like to do?`,
      choices: [
        { name: "Skip (keep existing)", value: "skip" },
        { name: "Overwrite", value: "overwrite" },
        { name: "Append to end", value: "append" },
        { name: "Skip all remaining conflicts", value: "skip-all" },
        { name: "Overwrite all remaining conflicts", value: "overwrite-all" },
        { name: "Append all remaining conflicts", value: "append-all" },
      ],
    },
  ]);

  if (action === "skip") {
    console.log(chalk.gray(`  ○ Skipped: ${displayPath}`));
    return false;
  }

  if (action === "overwrite") {
    writeFileAtomic(filePath, content);
    if (options?.executable) {
      fs.chmodSync(filePath, "755");
    }
    console.log(chalk.yellow(`  ↻ Overwritten: ${displayPath}`));
    recordWrite(filePath);
    return true;
  }

  if (action === "append") {
    appendToFile(filePath, content, options);
    console.log(chalk.blue(`  + Appended: ${displayPath}`));
    return true;
  }

  if (action === "skip-all") {
    globalWriteMode = "skip";
    console.log(chalk.gray(`  ○ Skipped: ${displayPath}`));
    return false;
  }

  if (action === "overwrite-all") {
    globalWriteMode = "force";
    writeFileAtomic(filePath, content);
    if (options?.executable) {
      fs.chmodSync(filePath, "755");
    }
    console.log(chalk.yellow(`  ↻ Overwritten: ${displayPath}`));
    recordWrite(filePath);
    return true;
  }

  if (action === "append-all") {
    globalWriteMode = "append";
    appendToFile(filePath, content, options);
    console.log(chalk.blue(`  + Appended: ${displayPath}`));
    return true;
  }

  return false;
}

/**
 * Ensure directory exists. When `createdDirs` is provided, skips duplicate
 * `mkdirSync` calls for directories already ensured within the same batch.
 */
export function ensureDir(dirPath: string, createdDirs?: Set<string>): void {
  if (!createdDirs) {
    fs.mkdirSync(dirPath, { recursive: true });
    return;
  }
  const resolved = path.resolve(dirPath);
  if (createdDirs.has(resolved)) {
    return;
  }
  fs.mkdirSync(resolved, { recursive: true });
  createdDirs.add(resolved);
}
