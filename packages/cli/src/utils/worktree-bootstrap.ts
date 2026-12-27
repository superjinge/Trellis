import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic-write.js";
import { toPosix } from "./posix.js";

export const WORKTREE_BOOTSTRAP_START =
  "# --- TRELLIS WORKTREE BOOTSTRAP START ---";
export const WORKTREE_BOOTSTRAP_END =
  "# --- TRELLIS WORKTREE BOOTSTRAP END ---";

const WORKTREE_EXCLUDES_START = "# --- TRELLIS WORKTREE EXCLUDES START ---";
const WORKTREE_EXCLUDES_END = "# --- TRELLIS WORKTREE EXCLUDES END ---";

/**
 * Top-level candidate directories synced at Tier 1 when completely gitignored,
 * or inspected at Tier 2 / Tier 3 when partially tracked.
 */
export const WORKTREE_CANDIDATE_DIRS: readonly string[] = [
  ".trellis",
  ".agents",
  ".agent",
  ".claude",
  ".cursor",
  ".codex",
  ".gemini",
  ".github/copilot",
  ".opencode",
  ".pi",
  ".omp",
  ".qoder",
  ".codebuddy",
  ".factory",
  ".kiro",
  ".trae",
  ".zcode",
  ".grok",
  ".kimi-code",
  ".snow",
];

/**
 * Root-level AI instruction files synced into linked worktrees when gitignored
 * in the main checkout. Git-tracked root files are never touched.
 */
export const WORKTREE_CANDIDATE_ROOT_FILES: readonly string[] = [
  "AGENTS.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
];

/**
 * Immediate Trellis-relevant subpaths under partially-tracked candidate dirs.
 * Deliberately excludes `worktrees` / `worktree` so nested worktree containers
 * (e.g. `.claude/worktrees/`, `.cursor/worktrees/`) are never symlinked.
 */
export const WORKTREE_TIER2_SUBPATHS: readonly string[] = [
  "hooks",
  "hooks.json",
  "settings.json",
  "settings.local.json",
  "config.json",
  "config.toml",
  "package.json",
  "agents",
  "commands",
  "workflows",
  "extensions",
  "plugins",
  "lib",
  "skills",
  "prompts",
];

const WORKTREE_TIER3_CONTAINERS: ReadonlySet<string> = new Set([
  "skills",
  "agents",
  "commands",
  "workflows",
  "prompts",
  "extensions",
  "plugins",
]);

const EPHEMERAL_APPDATA_WORKTREE_RE =
  /\/(?:\.gemini\/)?antigravity[^/]*\/worktrees(?:\/|$)/i;

export interface WorktreeHookOptions {
  dryRun?: boolean;
}

export interface InstallWorktreeHookResult {
  installed: boolean;
  hookPath: string | null;
}

export interface RemoveWorktreeHookResult {
  removed: boolean;
  hookPath: string | null;
}

export interface SyncWorktreeOptions {
  targetWorktree?: string;
  dryRun?: boolean;
}

export interface SyncWorktreeResult {
  mainWorktree: string | null;
  syncedWorktrees: string[];
  createdSymlinks: string[];
}

interface WorktreeRecord {
  worktreePath: string;
  bare: boolean;
}

function runGitStdout(cwd: string, args: readonly string[]): string | null {
  try {
    return execFileSync("git", ["-C", cwd, ...args], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function isGitIgnored(repoRoot: string, relPosixPath: string): boolean {
  try {
    const res = spawnSync(
      "git",
      ["-C", repoRoot, "check-ignore", "-q", "--", relPosixPath],
      { stdio: "ignore" },
    );
    return res.status === 0;
  } catch {
    return false;
  }
}

function safeRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

function statOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.statSync(targetPath);
  } catch {
    return null;
  }
}

function isWithinRoot(candidateReal: string, rootReal: string): boolean {
  return (
    candidateReal === rootReal || candidateReal.startsWith(rootReal + path.sep)
  );
}

function hasSymlinkAtOrUnderRoot(
  rootDir: string,
  relPosixPath: string,
): boolean {
  const segments = relPosixPath.split("/").filter((seg) => seg.length > 0);
  let cur = rootDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const lst = lstatOrNull(cur);
    if (lst?.isSymbolicLink()) {
      return true;
    }
  }
  return false;
}

function isTrellisLeafName(leafName: string): boolean {
  return (
    leafName === "trellis" ||
    leafName.startsWith("trellis-") ||
    leafName.startsWith("trellis.")
  );
}

function isEphemeralAppDataWorktree(worktreePath: string): boolean {
  return EPHEMERAL_APPDATA_WORKTREE_RE.test(toPosix(worktreePath));
}

function resolveGitCommonDir(cwd: string): string | null {
  const raw = runGitStdout(cwd, ["rev-parse", "--git-common-dir"]);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const resolved = path.resolve(cwd, trimmed);
  const st = statOrNull(resolved);
  if (!st?.isDirectory()) {
    return null;
  }
  return safeRealpath(resolved) ?? resolved;
}

function listWorktrees(cwd: string): WorktreeRecord[] | null {
  const raw = runGitStdout(cwd, ["worktree", "list", "--porcelain"]);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }

  const records: WorktreeRecord[] = [];
  let currentPath: string | null = null;
  let currentBare = false;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.length === 0) {
      if (currentPath !== null) {
        records.push({ worktreePath: currentPath, bare: currentBare });
        currentPath = null;
        currentBare = false;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (currentPath !== null) {
        records.push({ worktreePath: currentPath, bare: currentBare });
      }
      currentPath = line.slice("worktree ".length).trim();
      currentBare = false;
    } else if (line === "bare") {
      currentBare = true;
    }
  }

  if (currentPath !== null) {
    records.push({ worktreePath: currentPath, bare: currentBare });
  }

  return records;
}

/**
 * Build the managed POSIX `sh` block placed inside `<commonDir>/hooks/post-checkout`.
 *
 * Runs inside an isolated subshell `( ... )` so unsetting hook-local `GIT_*`
 * environment variables and defining local shell helpers never leaks into user
 * hook commands before or after the managed block.
 */
export function buildWorktreeBootstrapBlock(): string {
  const candidateList = WORKTREE_CANDIDATE_DIRS.join(" ");
  const rootFileList = WORKTREE_CANDIDATE_ROOT_FILES.join(" ");
  const tier2List = WORKTREE_TIER2_SUBPATHS.join(" ");
  const tier3CasePattern = [...WORKTREE_TIER3_CONTAINERS].join("|");

  return [
    WORKTREE_BOOTSTRAP_START,
    "_trellis_worktree_bootstrap() (",
    '  prev_head="${1:-}"',
    '  is_branch="${3:-}"',
    '  case "$prev_head" in',
    '    ""|*[!0]*) exit 0 ;;',
    "  esac",
    '  [ "$is_branch" = "1" ] || exit 0',
    "",
    '  wt_top="$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0',
    '  [ -n "$wt_top" ] || exit 0',
    '  worktree_real="$(cd "$wt_top" 2>/dev/null && pwd -P)" || exit 0',
    '  case "$worktree_real" in',
    "    */.gemini/antigravity*/worktrees/*|*/antigravity*/worktrees/*) exit 0 ;;",
    "  esac",
    "",
    '  raw_common="$(git rev-parse --git-common-dir 2>/dev/null)" || exit 0',
    '  [ -n "$raw_common" ] || exit 0',
    '  case "$raw_common" in',
    '    /*|[A-Za-z]:/*|[A-Za-z]:\\\\*) common_dir="$(cd "$raw_common" 2>/dev/null && pwd -P)" || exit 0 ;;',
    '    *) common_dir="$(cd "$wt_top/$raw_common" 2>/dev/null && pwd -P)" || exit 0 ;;',
    "  esac",
    "",
    "  unset GIT_DIR GIT_WORK_TREE GIT_IMPLICIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR",
    "",
    '  wt_list="$(git -C "$worktree_real" worktree list --porcelain 2>/dev/null)" || exit 0',
    '  first_wt=""',
    "  is_bare=0",
    "  while IFS= read -r line; do",
    '    [ -n "$line" ] || break',
    '    case "$line" in',
    '      "worktree "*)',
    '        [ -z "$first_wt" ] && first_wt="${line#worktree }"',
    "        ;;",
    '      "bare")',
    "        is_bare=1",
    "        ;;",
    "    esac",
    "  done <<EOF",
    "$wt_list",
    "EOF",
    '  [ "$is_bare" = "0" ] || exit 0',
    '  [ -n "$first_wt" ] || exit 0',
    '  main_repo_root="$(cd "$first_wt" 2>/dev/null && pwd -P)" || exit 0',
    '  [ "$worktree_real" != "$main_repo_root" ] || exit 0',
    "",
    '  needed_excludes=""',
    '  dir_links=""',
    "  _trellis_link_rel() {",
    '    rel_path="$1"',
    '    src_path="$main_repo_root/$rel_path"',
    '    dst_path="$worktree_real/$rel_path"',
    '    [ -e "$src_path" ] || return 1',
    '    [ ! -e "$dst_path" ] && [ ! -L "$dst_path" ] || return 1',
    '    dst_parent="$(dirname "$dst_path")"',
    '    [ ! -L "$dst_parent" ] || return 1',
    '    mkdir -p "$dst_parent" 2>/dev/null || return 1',
    '    ln -s "$src_path" "$dst_path" 2>/dev/null || return 1',
    '    if ! git -C "$worktree_real" check-ignore -q -- "$rel_path" 2>/dev/null; then',
    '      if [ -z "$needed_excludes" ]; then',
    '        needed_excludes="/$rel_path"',
    "      else",
    '        needed_excludes="$needed_excludes',
    '/$rel_path"',
    "      fi",
    '      if [ -d "$src_path" ]; then',
    '        if [ -z "$dir_links" ]; then',
    '          dir_links="$rel_path"',
    "        else",
    '          dir_links="$dir_links',
    '$rel_path"',
    "        fi",
    "      fi",
    "    fi",
    "    return 0",
    "  }",
    "",
    `  for dir in ${candidateList}; do`,
    '    [ -d "$main_repo_root/$dir" ] || continue',
    '    [ ! -L "$worktree_real/$dir" ] || continue',
    '    case "$dir" in',
    "      */*)",
    '        dir_parent="$(dirname "$worktree_real/$dir")"',
    '        [ ! -L "$dir_parent" ] || continue',
    "        ;;",
    "    esac",
    '    if [ ! -e "$worktree_real/$dir" ] && git -C "$main_repo_root" check-ignore -q -- "$dir" 2>/dev/null; then',
    '      _trellis_link_rel "$dir"',
    "      continue",
    "    fi",
    `    for sub in ${tier2List}; do`,
    '      [ -e "$main_repo_root/$dir/$sub" ] || continue',
    '      [ ! -L "$worktree_real/$dir/$sub" ] || continue',
    '      if [ ! -e "$worktree_real/$dir/$sub" ] && git -C "$main_repo_root" check-ignore -q -- "$dir/$sub" 2>/dev/null; then',
    '        _trellis_link_rel "$dir/$sub"',
    "        continue",
    "      fi",
    '      case "$sub" in',
    `        ${tier3CasePattern})`,
    '          [ -d "$main_repo_root/$dir/$sub" ] || continue',
    '          for leaf_path in "$main_repo_root/$dir/$sub"/trellis "$main_repo_root/$dir/$sub"/trellis-* "$main_repo_root/$dir/$sub"/trellis.*; do',
    '            [ -e "$leaf_path" ] || continue',
    '            leaf_name="$(basename "$leaf_path")"',
    '            rel_leaf="$dir/$sub/$leaf_name"',
    '            [ ! -e "$worktree_real/$rel_leaf" ] && [ ! -L "$worktree_real/$rel_leaf" ] || continue',
    '            if git -C "$main_repo_root" check-ignore -q -- "$rel_leaf" 2>/dev/null; then',
    '              _trellis_link_rel "$rel_leaf"',
    "            fi",
    "          done",
    "          ;;",
    "      esac",
    "    done",
    "  done",
    "",
    `  for rfile in ${rootFileList}; do`,
    '    [ -e "$main_repo_root/$rfile" ] || continue',
    '    [ ! -d "$main_repo_root/$rfile" ] || continue',
    '    [ ! -e "$worktree_real/$rfile" ] && [ ! -L "$worktree_real/$rfile" ] || continue',
    '    if git -C "$main_repo_root" check-ignore -q -- "$rfile" 2>/dev/null; then',
    '      _trellis_link_rel "$rfile"',
    "    fi",
    "  done",
    "",
    '  if [ -n "$needed_excludes" ] && [ -d "$common_dir" ]; then',
    '    mkdir -p "$common_dir/info" 2>/dev/null || true',
    '    excl_file="$common_dir/info/exclude"',
    '    excl_tmp="$common_dir/info/.exclude.$$.tmp"',
    `    excl_start="${WORKTREE_EXCLUDES_START}"`,
    `    excl_end="${WORKTREE_EXCLUDES_END}"`,
    '    : > "$excl_tmp" 2>/dev/null || exit 0',
    '    existing_managed=""',
    '    if [ -f "$excl_file" ]; then',
    "      in_block=0",
    '      while IFS= read -r eline || [ -n "$eline" ]; do',
    '        if [ "$eline" = "$excl_start" ]; then',
    "          in_block=1",
    "          continue",
    "        fi",
    '        if [ "$eline" = "$excl_end" ]; then',
    "          in_block=0",
    "          continue",
    "        fi",
    '        if [ "$in_block" = "1" ]; then',
    '          existing_managed="$existing_managed',
    '$eline"',
    "        else",
    '          printf \'%s\\n\' "$eline" >> "$excl_tmp"',
    "        fi",
    '      done < "$excl_file"',
    "    fi",
    '    printf \'%s\\n\' "$excl_start" >> "$excl_tmp"',
    '    merged_lines="$(printf \'%s\\n%s\\n\' "$existing_managed" "$needed_excludes" | awk \'NF && !seen[$0]++\')"',
    '    if [ -n "$merged_lines" ]; then',
    '      printf \'%s\\n\' "$merged_lines" >> "$excl_tmp"',
    "    fi",
    '    printf \'%s\\n\' "$excl_end" >> "$excl_tmp"',
    '    mv "$excl_tmp" "$excl_file" 2>/dev/null || rm -f "$excl_tmp" 2>/dev/null || true',
    "  fi",
    "",
    '  if [ -n "$dir_links" ]; then',
    "    while IFS= read -r drel; do",
    '      [ -n "$drel" ] || continue',
    '      if [ -L "$worktree_real/$drel" ] && ! git -C "$worktree_real" check-ignore -q -- "$drel" 2>/dev/null; then',
    '        rm -f "$worktree_real/$drel" 2>/dev/null || continue',
    '        mkdir -p "$worktree_real/$drel" 2>/dev/null || continue',
    '        if git -C "$worktree_real" check-ignore -q -- "$drel" 2>/dev/null; then',
    '          for child_src in "$main_repo_root/$drel"/* "$main_repo_root/$drel"/.[!.]* "$main_repo_root/$drel"/..?*; do',
    '            [ -e "$child_src" ] || [ -L "$child_src" ] || continue',
    '            ln -s "$child_src" "$worktree_real/$drel/$(basename "$child_src")" 2>/dev/null || true',
    "          done",
    "        else",
    '          rmdir "$worktree_real/$drel" 2>/dev/null || true',
    "        fi",
    "      fi",
    "    done <<EOF",
    "$dir_links",
    "EOF",
    "  fi",
    ")",
    '_trellis_worktree_bootstrap "${1:-}" "${2:-}" "${3:-}" || true',
    WORKTREE_BOOTSTRAP_END,
  ].join("\n");
}

function mergeManagedHookContent(
  existingContent: string | null,
  managedBlock: string,
): string {
  if (existingContent === null || existingContent.trim().length === 0) {
    return `#!/bin/sh\n\n${managedBlock}\n`;
  }

  const startIdx = existingContent.indexOf(WORKTREE_BOOTSTRAP_START);
  if (startIdx !== -1) {
    const endIdx = existingContent.indexOf(WORKTREE_BOOTSTRAP_END, startIdx);
    if (endIdx !== -1) {
      const before = existingContent.slice(0, startIdx);
      const after = existingContent.slice(
        endIdx + WORKTREE_BOOTSTRAP_END.length,
      );
      const merged = `${before}${managedBlock}${after}`;
      return merged.endsWith("\n") ? merged : `${merged}\n`;
    }
  }

  const normalized = existingContent.startsWith("#!")
    ? existingContent
    : `#!/bin/sh\n${existingContent}`;
  const trimmedEnd = normalized.replace(/\s+$/, "");
  return `${trimmedEnd}\n\n${managedBlock}\n`;
}

interface StripBlockResult {
  found: boolean;
  remaining: string;
}

function stripDelimitedBlock(
  content: string,
  startMarker: string,
  endMarker: string,
): StripBlockResult {
  const startIdx = content.indexOf(startMarker);
  if (startIdx === -1) {
    return { found: false, remaining: content };
  }
  const endIdx = content.indexOf(endMarker, startIdx);
  if (endIdx === -1) {
    return { found: false, remaining: content };
  }

  const before = content.slice(0, startIdx).replace(/[ \t]*$/, "");
  let after = content.slice(endIdx + endMarker.length);
  if (after.startsWith("\r\n")) {
    after = after.slice(2);
  } else if (after.startsWith("\n")) {
    after = after.slice(1);
  }

  const joined =
    before.endsWith("\n\n") && after.startsWith("\n")
      ? `${before}${after.replace(/^\n+/, "")}`
      : `${before}${after}`;
  return { found: true, remaining: joined };
}

function hasOnlyShebangOrWhitespace(content: string): boolean {
  const nonEmptyLines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length === 0) {
    return true;
  }
  return (
    nonEmptyLines.length === 1 && (nonEmptyLines[0]?.startsWith("#!") ?? false)
  );
}

function updateCommonInfoExclude(
  commonDir: string,
  addPatterns: ReadonlySet<string>,
): void {
  if (addPatterns.size === 0) {
    return;
  }
  const infoDir = path.join(commonDir, "info");
  const excludePath = path.join(infoDir, "exclude");
  fs.mkdirSync(infoDir, { recursive: true });

  const existing = fs.existsSync(excludePath)
    ? fs.readFileSync(excludePath, "utf-8")
    : "";

  const existingManaged = new Set<string>();
  const startIdx = existing.indexOf(WORKTREE_EXCLUDES_START);
  if (startIdx !== -1) {
    const endIdx = existing.indexOf(WORKTREE_EXCLUDES_END, startIdx);
    if (endIdx !== -1) {
      const inner = existing.slice(
        startIdx + WORKTREE_EXCLUDES_START.length,
        endIdx,
      );
      for (const line of inner.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          existingManaged.add(trimmed);
        }
      }
    }
  }

  let hasNew = false;
  for (const pat of addPatterns) {
    if (!existingManaged.has(pat)) {
      existingManaged.add(pat);
      hasNew = true;
    }
  }
  if (!hasNew && startIdx !== -1) {
    return;
  }

  const stripped = stripDelimitedBlock(
    existing,
    WORKTREE_EXCLUDES_START,
    WORKTREE_EXCLUDES_END,
  ).remaining.replace(/\s+$/, "");

  const block = [
    WORKTREE_EXCLUDES_START,
    ...[...existingManaged],
    WORKTREE_EXCLUDES_END,
  ].join("\n");

  const nextContent =
    stripped.length > 0 ? `${stripped}\n\n${block}\n` : `${block}\n`;
  writeFileAtomic(excludePath, nextContent);
}

function removeCommonInfoExcludeBlock(
  commonDir: string,
  dryRun: boolean,
): void {
  const excludePath = path.join(commonDir, "info", "exclude");
  if (!fs.existsSync(excludePath)) {
    return;
  }
  const existing = fs.readFileSync(excludePath, "utf-8");
  const stripped = stripDelimitedBlock(
    existing,
    WORKTREE_EXCLUDES_START,
    WORKTREE_EXCLUDES_END,
  );
  if (!stripped.found || dryRun) {
    return;
  }
  const trimmed = stripped.remaining.replace(/\s+$/, "");
  const nextContent = trimmed.length > 0 ? `${trimmed}\n` : "";
  writeFileAtomic(excludePath, nextContent);
}

/**
 * Install or update the Trellis worktree bootstrap block inside
 * `<gitCommonDir>/hooks/post-checkout`, preserving any user hook lines
 * before or after the managed block.
 */
export function installWorktreeBootstrapHook(
  cwd: string,
  options?: WorktreeHookOptions,
): InstallWorktreeHookResult {
  const commonDir = resolveGitCommonDir(cwd);
  if (commonDir === null) {
    return { installed: false, hookPath: null };
  }

  const dryRun = options?.dryRun === true;
  const hooksDir = path.join(commonDir, "hooks");
  const hookPath = path.join(hooksDir, "post-checkout");
  const managedBlock = buildWorktreeBootstrapBlock();

  const existingContent = fs.existsSync(hookPath)
    ? fs.readFileSync(hookPath, "utf-8")
    : null;
  const nextContent = mergeManagedHookContent(existingContent, managedBlock);

  if (!dryRun) {
    fs.mkdirSync(hooksDir, { recursive: true });
    const existingStat = statOrNull(hookPath);
    const isExecutable =
      existingStat !== null && (existingStat.mode & 0o111) !== 0;
    if (existingContent !== nextContent) {
      writeFileAtomic(hookPath, nextContent);
      fs.chmodSync(hookPath, 0o755);
    } else if (!isExecutable) {
      fs.chmodSync(hookPath, 0o755);
    }
  }

  return { installed: true, hookPath };
}

/**
 * Remove only the Trellis-managed worktree bootstrap block from
 * `<gitCommonDir>/hooks/post-checkout` (and any managed symlink exclude block
 * in `<gitCommonDir>/info/exclude`). Unlinks `post-checkout` if only a shebang
 * or whitespace remains; otherwise preserves user hook lines atomically with
 * `0o755`.
 */
function removeManagedWorktreeRootFileSymlinks(
  cwd: string,
  dryRun: boolean,
): void {
  const records = listWorktrees(cwd);
  const firstRecord = records?.[0];
  if (!records || !firstRecord || firstRecord.bare) {
    return;
  }

  const mainReal = safeRealpath(firstRecord.worktreePath);
  const mainLexical = path.resolve(firstRecord.worktreePath);
  if (mainReal === null) {
    return;
  }

  for (const rec of records.slice(1)) {
    if (rec.bare) {
      continue;
    }
    const wtReal = safeRealpath(rec.worktreePath);
    if (
      wtReal === null ||
      wtReal === mainReal ||
      isEphemeralAppDataWorktree(rec.worktreePath) ||
      isEphemeralAppDataWorktree(wtReal)
    ) {
      continue;
    }

    for (const relFile of WORKTREE_CANDIDATE_ROOT_FILES) {
      const wtFile = path.join(wtReal, ...relFile.split("/"));
      const wtLstat = lstatOrNull(wtFile);
      if (!wtLstat?.isSymbolicLink()) {
        continue;
      }

      const mainCandidates = new Set<string>([
        path.join(mainReal, ...relFile.split("/")),
        path.join(mainLexical, ...relFile.split("/")),
      ]);
      const mainFileReal = safeRealpath(
        path.join(mainReal, ...relFile.split("/")),
      );
      if (mainFileReal !== null) {
        mainCandidates.add(mainFileReal);
      }

      let pointsToMain = false;
      try {
        const rawTarget = fs.readlinkSync(wtFile);
        const resolvedTarget = path.resolve(path.dirname(wtFile), rawTarget);
        if (mainCandidates.has(resolvedTarget)) {
          pointsToMain = true;
        }
      } catch {
        // Ignore unreadable symlink
      }
      if (!pointsToMain) {
        const wtFileReal = safeRealpath(wtFile);
        if (wtFileReal !== null && mainCandidates.has(wtFileReal)) {
          pointsToMain = true;
        }
      }

      if (pointsToMain && !dryRun) {
        try {
          fs.unlinkSync(wtFile);
        } catch {
          // Best-effort cleanup of managed root-file symlink.
        }
      }
    }
  }
}

export function removeWorktreeBootstrapHook(
  cwd: string,
  options?: WorktreeHookOptions,
): RemoveWorktreeHookResult {
  const commonDir = resolveGitCommonDir(cwd);
  if (commonDir === null) {
    return { removed: false, hookPath: null };
  }

  const dryRun = options?.dryRun === true;
  removeManagedWorktreeRootFileSymlinks(cwd, dryRun);
  removeCommonInfoExcludeBlock(commonDir, dryRun);

  const hookPath = path.join(commonDir, "hooks", "post-checkout");
  if (!fs.existsSync(hookPath)) {
    return { removed: false, hookPath };
  }

  const existing = fs.readFileSync(hookPath, "utf-8");
  const stripped = stripDelimitedBlock(
    existing,
    WORKTREE_BOOTSTRAP_START,
    WORKTREE_BOOTSTRAP_END,
  );
  if (!stripped.found) {
    return { removed: false, hookPath };
  }

  if (!dryRun) {
    if (hasOnlyShebangOrWhitespace(stripped.remaining)) {
      fs.unlinkSync(hookPath);
    } else {
      const normalized = stripped.remaining.endsWith("\n")
        ? stripped.remaining
        : `${stripped.remaining}\n`;
      writeFileAtomic(hookPath, normalized);
      fs.chmodSync(hookPath, 0o755);
    }
  }

  return { removed: true, hookPath };
}

interface PendingDirLink {
  wtRoot: string;
  relPosixPath: string;
  srcPath: string;
  dstPath: string;
}

function syncDirectoryChildSymlinks(
  srcDir: string,
  dstDir: string,
  wtRoot: string,
  dryRun: boolean,
): string[] {
  let children: string[];
  try {
    children = fs.readdirSync(srcDir).sort();
  } catch {
    return [];
  }

  const dstReal = safeRealpath(dstDir);
  if (!dryRun && (dstReal === null || !isWithinRoot(dstReal, wtRoot))) {
    return [];
  }

  const created: string[] = [];
  for (const childName of children) {
    const childSrc = path.join(srcDir, childName);
    const childStat = statOrNull(childSrc);
    if (childStat === null) {
      continue;
    }
    const childDst = path.join(dstDir, childName);
    if (lstatOrNull(childDst) !== null) {
      continue;
    }
    if (!dryRun) {
      const linkType: fs.symlink.Type = childStat.isDirectory()
        ? process.platform === "win32"
          ? "junction"
          : "dir"
        : "file";
      fs.symlinkSync(childSrc, childDst, linkType);
    }
    created.push(toPosix(childDst));
  }
  return created;
}

function recordExistingDirState(
  mainRoot: string,
  wtRoot: string,
  relPosixPath: string,
  dryRun: boolean,
  neededExcludes: Set<string>,
  pendingDirLinks: PendingDirLink[],
  created: string[],
): boolean {
  const srcPath = path.join(mainRoot, ...relPosixPath.split("/"));
  const srcStat = statOrNull(srcPath);
  if (!srcStat?.isDirectory()) {
    return false;
  }

  const dstPath = path.join(wtRoot, ...relPosixPath.split("/"));
  const dstLstat = lstatOrNull(dstPath);
  if (dstLstat === null) {
    return false;
  }

  if (dstLstat.isSymbolicLink()) {
    const srcReal = safeRealpath(srcPath);
    const dstReal = safeRealpath(dstPath);
    if (
      !dryRun &&
      srcReal !== null &&
      srcReal === dstReal &&
      !isGitIgnored(wtRoot, relPosixPath)
    ) {
      neededExcludes.add(`/${relPosixPath}`);
      pendingDirLinks.push({ wtRoot, relPosixPath, srcPath, dstPath });
    }
    return true;
  }

  if (
    dstLstat.isDirectory() &&
    !hasSymlinkAtOrUnderRoot(wtRoot, relPosixPath) &&
    isGitIgnored(wtRoot, relPosixPath)
  ) {
    created.push(
      ...syncDirectoryChildSymlinks(srcPath, dstPath, wtRoot, dryRun),
    );
    return true;
  }

  return false;
}

function healUnignoredDirSymlinks(
  pendingDirLinks: readonly PendingDirLink[],
  createdSymlinks: string[],
): void {
  for (const item of pendingDirLinks) {
    const lst = lstatOrNull(item.dstPath);
    if (!lst?.isSymbolicLink()) {
      continue;
    }
    if (isGitIgnored(item.wtRoot, item.relPosixPath)) {
      continue;
    }

    // An in-tree negated glob + directory-only trailing-slash rule (such as
    // `!.claude/skills/**` + `.claude/skills/trellis-*/`) outranks
    // `$GIT_COMMON_DIR/info/exclude` and refuses to match a symlink (`S_IFLNK`).
    // Materializing a real directory (`S_IFDIR`) lets the trailing-slash rule
    // ignore the directory natively while symlinking its immediate children.
    fs.unlinkSync(item.dstPath);
    const normalizedOld = toPosix(item.dstPath);
    const oldIdx = createdSymlinks.indexOf(normalizedOld);
    if (oldIdx !== -1) {
      createdSymlinks.splice(oldIdx, 1);
    }

    fs.mkdirSync(item.dstPath, { recursive: true });
    if (!isGitIgnored(item.wtRoot, item.relPosixPath)) {
      fs.rmSync(item.dstPath, { recursive: true, force: true });
      continue;
    }

    const childLinks = syncDirectoryChildSymlinks(
      item.srcPath,
      item.dstPath,
      item.wtRoot,
      false,
    );
    createdSymlinks.push(...childLinks);
  }
}

function createWorktreeSymlink(
  mainRoot: string,
  wtRoot: string,
  relPosixPath: string,
  dryRun: boolean,
  neededExcludes: Set<string>,
  pendingDirLinks: PendingDirLink[],
): boolean {
  const srcPath = path.join(mainRoot, ...relPosixPath.split("/"));
  const srcStat = statOrNull(srcPath);
  if (srcStat === null) {
    return false;
  }

  if (hasSymlinkAtOrUnderRoot(wtRoot, relPosixPath)) {
    return false;
  }

  const dstPath = path.join(wtRoot, ...relPosixPath.split("/"));
  if (lstatOrNull(dstPath) !== null) {
    return false;
  }

  if (dryRun) {
    return true;
  }

  const dstParent = path.dirname(dstPath);
  fs.mkdirSync(dstParent, { recursive: true });
  const parentReal = safeRealpath(dstParent);
  if (parentReal === null || !isWithinRoot(parentReal, wtRoot)) {
    return false;
  }

  const linkType: fs.symlink.Type = srcStat.isDirectory()
    ? process.platform === "win32"
      ? "junction"
      : "dir"
    : "file";
  fs.symlinkSync(srcPath, dstPath, linkType);

  if (!isGitIgnored(wtRoot, relPosixPath)) {
    neededExcludes.add(`/${relPosixPath}`);
    if (srcStat.isDirectory()) {
      pendingDirLinks.push({ wtRoot, relPosixPath, srcPath, dstPath });
    }
  }
  return true;
}

function syncSingleWorktree(
  mainRoot: string,
  wtRoot: string,
  dryRun: boolean,
  neededExcludes: Set<string>,
  pendingDirLinks: PendingDirLink[],
): string[] {
  const created: string[] = [];

  for (const dir of WORKTREE_CANDIDATE_DIRS) {
    const mainDir = path.join(mainRoot, ...dir.split("/"));
    const mainDirStat = statOrNull(mainDir);
    if (!mainDirStat?.isDirectory()) {
      continue;
    }

    const wtDir = path.join(wtRoot, ...dir.split("/"));
    if (isGitIgnored(mainRoot, dir)) {
      if (
        recordExistingDirState(
          mainRoot,
          wtRoot,
          dir,
          dryRun,
          neededExcludes,
          pendingDirLinks,
          created,
        )
      ) {
        continue;
      }
      if (hasSymlinkAtOrUnderRoot(wtRoot, dir)) {
        continue;
      }
      if (lstatOrNull(wtDir) === null) {
        if (
          createWorktreeSymlink(
            mainRoot,
            wtRoot,
            dir,
            dryRun,
            neededExcludes,
            pendingDirLinks,
          )
        ) {
          created.push(toPosix(path.join(wtRoot, ...dir.split("/"))));
        }
        continue;
      }
    }

    if (hasSymlinkAtOrUnderRoot(wtRoot, dir)) {
      continue;
    }

    for (const sub of WORKTREE_TIER2_SUBPATHS) {
      const relSub = `${dir}/${sub}`;
      const mainSub = path.join(mainRoot, ...relSub.split("/"));
      const mainSubStat = statOrNull(mainSub);
      if (mainSubStat === null) {
        continue;
      }

      const wtSub = path.join(wtRoot, ...relSub.split("/"));
      if (isGitIgnored(mainRoot, relSub)) {
        if (
          recordExistingDirState(
            mainRoot,
            wtRoot,
            relSub,
            dryRun,
            neededExcludes,
            pendingDirLinks,
            created,
          )
        ) {
          continue;
        }
        if (hasSymlinkAtOrUnderRoot(wtRoot, relSub)) {
          continue;
        }
        if (lstatOrNull(wtSub) === null) {
          if (
            createWorktreeSymlink(
              mainRoot,
              wtRoot,
              relSub,
              dryRun,
              neededExcludes,
              pendingDirLinks,
            )
          ) {
            created.push(toPosix(path.join(wtRoot, ...relSub.split("/"))));
          }
          continue;
        }
      }

      if (hasSymlinkAtOrUnderRoot(wtRoot, relSub)) {
        continue;
      }

      if (!WORKTREE_TIER3_CONTAINERS.has(sub) || !mainSubStat.isDirectory()) {
        continue;
      }

      let entries: string[];
      try {
        entries = fs.readdirSync(mainSub).sort();
      } catch {
        continue;
      }

      for (const leafName of entries) {
        if (!isTrellisLeafName(leafName)) {
          continue;
        }
        const relLeaf = `${relSub}/${leafName}`;
        if (!isGitIgnored(mainRoot, relLeaf)) {
          continue;
        }
        if (
          recordExistingDirState(
            mainRoot,
            wtRoot,
            relLeaf,
            dryRun,
            neededExcludes,
            pendingDirLinks,
            created,
          )
        ) {
          continue;
        }
        if (hasSymlinkAtOrUnderRoot(wtRoot, relLeaf)) {
          continue;
        }
        const wtLeaf = path.join(wtRoot, ...relLeaf.split("/"));
        if (lstatOrNull(wtLeaf) !== null) {
          continue;
        }
        if (
          createWorktreeSymlink(
            mainRoot,
            wtRoot,
            relLeaf,
            dryRun,
            neededExcludes,
            pendingDirLinks,
          )
        ) {
          created.push(toPosix(path.join(wtRoot, ...relLeaf.split("/"))));
        }
      }
    }
  }

  for (const relFile of WORKTREE_CANDIDATE_ROOT_FILES) {
    const mainFile = path.join(mainRoot, ...relFile.split("/"));
    const mainFileStat = statOrNull(mainFile);
    if (!mainFileStat?.isFile()) {
      continue;
    }
    if (!isGitIgnored(mainRoot, relFile)) {
      continue;
    }

    const wtFile = path.join(wtRoot, ...relFile.split("/"));
    const wtLstat = lstatOrNull(wtFile);
    if (wtLstat !== null) {
      if (wtLstat.isSymbolicLink() && !dryRun) {
        const srcReal = safeRealpath(mainFile);
        const dstReal = safeRealpath(wtFile);
        if (
          srcReal !== null &&
          srcReal === dstReal &&
          !isGitIgnored(wtRoot, relFile)
        ) {
          neededExcludes.add(`/${relFile}`);
        }
      }
      continue;
    }

    if (hasSymlinkAtOrUnderRoot(wtRoot, relFile)) {
      continue;
    }

    if (
      createWorktreeSymlink(
        mainRoot,
        wtRoot,
        relFile,
        dryRun,
        neededExcludes,
        pendingDirLinks,
      )
    ) {
      created.push(toPosix(wtFile));
    }
  }

  return created;
}

/**
 * Synchronize gitignored Trellis & platform customizations from the main
 * working tree into existing linked git worktrees using the 3-tier
 * `git check-ignore` symlink strategy.
 */
export function syncLinkedWorktreeCustomizations(
  cwd: string,
  options?: SyncWorktreeOptions,
): SyncWorktreeResult {
  const records = listWorktrees(cwd);
  const firstRecord = records?.[0];
  if (!records || !firstRecord || firstRecord.bare) {
    return { mainWorktree: null, syncedWorktrees: [], createdSymlinks: [] };
  }

  const mainRoot = safeRealpath(firstRecord.worktreePath);
  if (mainRoot === null) {
    return { mainWorktree: null, syncedWorktrees: [], createdSymlinks: [] };
  }

  const dryRun = options?.dryRun === true;
  const targetArg = options?.targetWorktree?.trim();
  const linkedRealpaths: string[] = [];

  for (const rec of records.slice(1)) {
    if (rec.bare) {
      continue;
    }
    const wtReal = safeRealpath(rec.worktreePath);
    if (wtReal === null || wtReal === mainRoot) {
      continue;
    }
    if (
      targetArg === undefined &&
      (isEphemeralAppDataWorktree(rec.worktreePath) ||
        isEphemeralAppDataWorktree(wtReal))
    ) {
      continue;
    }
    linkedRealpaths.push(wtReal);
  }

  let targets: string[];
  if (targetArg !== undefined && targetArg.length > 0) {
    const resolvedTarget = safeRealpath(path.resolve(cwd, targetArg));
    if (resolvedTarget === null) {
      throw new Error(`Worktree path does not exist: ${targetArg}`);
    }
    if (resolvedTarget === mainRoot) {
      throw new Error(
        `Target path "${targetArg}" is the main working tree (${mainRoot}), not a linked worktree.`,
      );
    }
    if (!linkedRealpaths.includes(resolvedTarget)) {
      throw new Error(
        `Target path "${targetArg}" is not a linked git worktree of ${mainRoot}.`,
      );
    }
    targets = [resolvedTarget];
  } else {
    targets = linkedRealpaths;
  }

  const createdSymlinks: string[] = [];
  const neededExcludes = new Set<string>();
  const pendingDirLinks: PendingDirLink[] = [];

  for (const wtRoot of targets) {
    const created = syncSingleWorktree(
      mainRoot,
      wtRoot,
      dryRun,
      neededExcludes,
      pendingDirLinks,
    );
    createdSymlinks.push(...created);
  }

  if (!dryRun && neededExcludes.size > 0) {
    const commonDir = resolveGitCommonDir(mainRoot);
    if (commonDir !== null) {
      updateCommonInfoExclude(commonDir, neededExcludes);
    }
  }

  if (!dryRun && pendingDirLinks.length > 0) {
    healUnignoredDirSymlinks(pendingDirLinks, createdSymlinks);
  }

  return {
    mainWorktree: mainRoot,
    syncedWorktrees: targets,
    createdSymlinks,
  };
}
