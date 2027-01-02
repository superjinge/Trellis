/**
 * Persisted Antigravity (CLI / 2.0 / IDE) session reader.
 *
 * Layout:
 *   - `~/.gemini/antigravity-cli/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 *   - `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 *   - `~/.gemini/antigravity-ide/brain/<conversation-id>/.system_generated/logs/transcript.jsonl`
 *   - or `$ANTIGRAVITY_BRAIN_DIR/<conversation-id>/.system_generated/logs/transcript.jsonl`
 *
 * Each line in `transcript.jsonl` is a step object with `type` (`USER_INPUT`,
 * `PLANNER_RESPONSE`, `SYSTEM_MESSAGE`, `GENERIC`, ...), `created_at`,
 * `content`, and optional `tool_calls`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { isBootstrapTurn, stripInjectionTags } from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import {
  readJsonl,
  readJsonlFiltered,
  readJsonlTail,
} from "../internal/jsonl.js";
import { antigravityBrainRoots } from "../internal/paths.js";
import {
  declaresColumn,
  findTable,
  requireColumns,
  scanAndDiscard,
  withSqliteDb,
  type SqliteWarningCopy,
} from "../internal/sqlite-adapter.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  MemWarning,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

interface AntigravityToolCall {
  name?: unknown;
  args?: Record<string, unknown>;
}

interface AntigravityEntry {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: unknown;
  truncated_fields?: unknown;
  cwd?: unknown;
  workspace_path?: unknown;
  workspacePaths?: unknown;
  tool_calls?: AntigravityToolCall[];
}

interface AntigravityBuilt {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
}

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*)\s*<\/USER_REQUEST>/;
const META_BLOCK_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>/g;

function unwrapArgString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed;
    } catch {
      /* fall through to raw string */
    }
  }
  return trimmed;
}

function cleanUserContent(raw: string): string {
  const withoutMeta = raw.replace(META_BLOCK_RE, "").trim();
  const match = USER_REQUEST_RE.exec(withoutMeta);
  const extracted = match ? match[1] : withoutMeta;
  return stripInjectionTags(extracted).trim();
}

function cleanAssistantContent(raw: string): string {
  return stripInjectionTags(raw).trim();
}

function deriveTitle(firstUserText: string | undefined): string | undefined {
  if (!firstUserText) return undefined;
  const firstLine = firstUserText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function normalizeRepoRoot(dir: string): string {
  if (path.basename(dir) === ".trellis") {
    const parent = path.dirname(dir);
    if (parent !== dir) return parent;
  }
  return dir;
}

const HEAD_TAIL_BYTES = 16 * 1024;
const MID_SCAN_CHUNK = 1024 * 1024;
const TAIL_DEFAULT_MAX_SCAN_BYTES = 256 * 1024;
const NEWLINE_BYTE = 0x0a;
const OPEN_BRACE_BYTE = 0x7b;
const FALLBACK_CWD_RE =
  /"(?:tool_calls|cwd|workspace_path|workspacePaths)"/g;
const FALLBACK_TOOL_ARG_OR_CWD_RE =
  /"(?:Path|path|Cwd|cwd|DirectoryPath|workspace_path|workspacePaths)"/;

function nonEmptyTrimmed(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function readAtExact(
  fd: number,
  target: Buffer,
  length: number,
  position: number,
): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, target, total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  return total;
}

/**
 * Scan `[startOffset, fileSize)` on an already-open fd for fallback cwd keys
 * (`cwd`, `workspace_path`, `workspacePaths`, or tool-call path args). Uses a
 * single precompiled latin1 regex to jump directly to matching lines and calls
 * `JSON.parse` only on those lines (reusing `readJsonlFiltered` semantics
 * without re-opening or re-scanning head bytes).
 */
function scanFallbackCwdFromOffset(
  fd: number,
  startOffset: number,
  fileSize: number,
  votes: Map<string, number>,
  workspaceRootCache: Map<string, string | undefined>,
  scanBuf: Buffer,
): string | undefined {
  let pos = startOffset;
  let leftover = Buffer.alloc(0);
  while (pos < fileSize) {
    const toRead = Math.min(scanBuf.length, fileSize - pos);
    const n = readAtExact(fd, scanBuf, toRead, pos);
    if (n === 0) break;
    pos += n;
    const isEof = pos >= fileSize;
    let view: Buffer;
    if (leftover.length > 0) {
      view = Buffer.concat([leftover, scanBuf.subarray(0, n)]);
      leftover = Buffer.alloc(0);
    } else {
      view = scanBuf.subarray(0, n);
    }
    let completeEnd = view.length;
    if (!isEof) {
      const lastNl = view.lastIndexOf(NEWLINE_BYTE);
      if (lastNl === -1) {
        leftover = Buffer.from(view);
        continue;
      }
      completeEnd = lastNl + 1;
      if (completeEnd < view.length) {
        leftover = Buffer.from(view.subarray(completeEnd));
      }
    }
    const text = view.toString("latin1", 0, completeEnd);
    FALLBACK_CWD_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = FALLBACK_CWD_RE.exec(text)) !== null) {
      const lineStart = text.lastIndexOf("\n", match.index) + 1;
      let lineEnd = text.indexOf("\n", match.index);
      if (lineEnd === -1) lineEnd = text.length;
      if (lineEnd > lineStart && view[lineStart] === OPEN_BRACE_BYTE) {
        if (
          match[0] !== '"tool_calls"' ||
          FALLBACK_TOOL_ARG_OR_CWD_RE.test(text.slice(lineStart, lineEnd))
        ) {
          try {
            const entry = JSON.parse(
              view.toString("utf8", lineStart, lineEnd),
            ) as AntigravityEntry;
            const explicit = explicitCwdFromEntry(entry);
            if (explicit) return explicit;
            recordToolCwdVotes(entry, votes, workspaceRootCache);
          } catch {
            /* skip malformed line */
          }
        }
      }
      FALLBACK_CWD_RE.lastIndex =
        lineEnd < text.length ? lineEnd + 1 : text.length;
    }
  }
  return undefined;
}

function parseJsonlBufferForward(
  buf: Buffer,
  len: number,
  allowPartialEnd: boolean,
  onEntry: (entry: AntigravityEntry) => unknown,
): boolean {
  let from = 0;
  while (from < len) {
    const nl = buf.indexOf(NEWLINE_BYTE, from);
    if (nl === -1 || nl >= len) {
      if (!allowPartialEnd) break;
      if (buf[from] === OPEN_BRACE_BYTE) {
        try {
          if (onEntry(JSON.parse(buf.toString("utf8", from, len)) as AntigravityEntry) === "stop") {
            return true;
          }
        } catch {
          /* skip malformed line */
        }
      }
      break;
    }
    if (nl > from && buf[from] === OPEN_BRACE_BYTE) {
      try {
        if (onEntry(JSON.parse(buf.toString("utf8", from, nl)) as AntigravityEntry) === "stop") {
          return true;
        }
      } catch {
        /* skip malformed line */
      }
    }
    from = nl + 1;
  }
  return false;
}

function findUpdatedInTailBuffer(
  buf: Buffer,
  len: number,
  dropLeadingFragment: boolean,
): string | undefined {
  let end = len;
  while (end > 0) {
    const nl = buf.lastIndexOf(NEWLINE_BYTE, end - 1);
    const lineStart = nl === -1 ? 0 : nl + 1;
    if (nl === -1 && dropLeadingFragment) break;
    if (end > lineStart && buf[lineStart] === OPEN_BRACE_BYTE) {
      try {
        const entry = JSON.parse(
          buf.toString("utf8", lineStart, end),
        ) as AntigravityEntry;
        if (
          (entry.type === "USER_INPUT" && typeof entry.content === "string") ||
          entry.type === "PLANNER_RESPONSE"
        ) {
          const ts = nonEmptyTrimmed(entry.created_at);
          if (ts) return ts;
        }
      } catch {
        /* skip malformed line */
      }
    }
    if (nl === -1) break;
    end = nl;
  }
  return undefined;
}

function findUpdatedFromTail(
  filePath: string,
  fileSize: number,
  fd: number,
  tailBuf: Buffer,
): string | undefined {
  const toRead = Math.min(HEAD_TAIL_BYTES, fileSize);
  const tailStart = fileSize - toRead;
  const n = readAtExact(fd, tailBuf, toRead, tailStart);
  const hit = findUpdatedInTailBuffer(tailBuf, n, tailStart > 0);
  if (hit) return hit;

  let updated: string | undefined;
  const pickUpdated = (entry: AntigravityEntry): "stop" | undefined => {
    if (
      (entry.type === "USER_INPUT" && typeof entry.content === "string") ||
      entry.type === "PLANNER_RESPONSE"
    ) {
      const ts = nonEmptyTrimmed(entry.created_at);
      if (ts) {
        updated = ts;
        return "stop";
      }
    }
    return undefined;
  };
  readJsonlTail<AntigravityEntry>(filePath, pickUpdated, TAIL_DEFAULT_MAX_SCAN_BYTES);
  if (!updated && fileSize > TAIL_DEFAULT_MAX_SCAN_BYTES) {
    readJsonlTail<AntigravityEntry>(filePath, pickUpdated, fileSize);
  }
  return updated;
}

function findWorkspaceRootFromPath(
  candidatePath: string,
  cache?: Map<string, string | undefined>,
): string | undefined {
  if (!path.isAbsolute(candidatePath)) return undefined;
  if (cache?.has(candidatePath)) return cache.get(candidatePath);
  // Ignore Antigravity's own app-data / brain / builtin paths when inferring project cwd.
  const normalized = candidatePath.replace(/\\/g, "/");
  if (
    normalized.includes("/.gemini/antigravity") ||
    normalized.includes("/.gemini/config/") ||
    normalized.includes("/.agents/skills/")
  ) {
    cache?.set(candidatePath, undefined);
    return undefined;
  }

  let cur = path.resolve(candidatePath);
  try {
    if (fs.existsSync(cur) && fs.statSync(cur).isFile()) {
      cur = path.dirname(cur);
    }
  } catch {
    cur = path.dirname(cur);
  }

  const start = cur;
  const visitedDirs: string[] = [];
  let result: string | undefined;
  while (cur !== path.dirname(cur)) {
    if (cache?.has(cur)) {
      result = cache.get(cur);
      break;
    }
    visitedDirs.push(cur);
    try {
      if (
        fs.existsSync(path.join(cur, ".trellis")) ||
        fs.existsSync(path.join(cur, ".git"))
      ) {
        result = normalizeRepoRoot(cur);
        break;
      }
    } catch {
      /* ignore stat failures */
    }
    cur = path.dirname(cur);
  }
  const resolved = result ?? normalizeRepoRoot(start);
  if (cache) {
    if (result !== undefined) {
      for (const dir of visitedDirs) cache.set(dir, result);
    } else {
      cache.set(start, resolved);
    }
    cache.set(candidatePath, resolved);
  }
  return resolved;
}

function explicitCwdFromEntry(entry: AntigravityEntry): string | undefined {
  if (typeof entry.cwd === "string" && entry.cwd.trim()) {
    return entry.cwd.trim();
  }
  if (typeof entry.workspace_path === "string" && entry.workspace_path.trim()) {
    return entry.workspace_path.trim();
  }
  if (
    Array.isArray(entry.workspacePaths) &&
    typeof entry.workspacePaths[0] === "string" &&
    entry.workspacePaths[0].trim()
  ) {
    return entry.workspacePaths[0].trim();
  }
  return undefined;
}

function recordToolCwdVotes(
  entry: AntigravityEntry,
  votes: Map<string, number>,
  workspaceRootCache?: Map<string, string | undefined>,
): void {
  if (!Array.isArray(entry.tool_calls)) return;
  for (const call of entry.tool_calls) {
    const args = call?.args;
    if (!args || typeof args !== "object") continue;
    for (const key of ["Path", "path", "Cwd", "cwd", "DirectoryPath"]) {
      const val = unwrapArgString(args[key]);
      if (!val) continue;
      const root = findWorkspaceRootFromPath(val, workspaceRootCache);
      if (root) {
        votes.set(root, (votes.get(root) ?? 0) + 1);
      }
    }
  }
}

function topVotedCwd(votes: Map<string, number>): string | undefined {
  let best: string | undefined;
  let bestCount = 0;
  for (const [candidate, count] of votes) {
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

interface AntigravitySummaryMeta {
  workspaces: string[];
  parentId?: string;
  nestingDepth: number;
  title?: string;
}

const SUMMARY_TABLE = "conversation_summaries";

const SQLITE_WARNINGS: SqliteWarningCopy = {
  unreadableCode: "antigravity-summary-db-unreadable",
  snapshotUnstableCode: "antigravity-summary-db-snapshot-unstable",
  schemaUnsupportedCode: "antigravity-summary-db-schema-unsupported",
  writingMessage: (dbPath) =>
    `Antigravity is writing to its summary database; falling back to transcripts (${dbPath})`,
  unreadableMessage: (dbPath, error) =>
    `cannot read Antigravity summary database (${dbPath}): ${error.message}`,
  unsupportedMessage: (dbPath, error) =>
    `unsupported Antigravity summary schema (${dbPath}): ${error.message}`,
};

function parseWorkspaceUris(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!/^file:/i.test(trimmed)) continue;
    try {
      const resolved = path.resolve(fileURLToPath(trimmed));
      if (!seen.has(resolved)) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {
      /* ignore malformed file URI */
    }
  }
  return out;
}

function readSummaryCatalog(
  brainRoot: string,
  warnings: MemWarning[],
): Map<string, AntigravitySummaryMeta> {
  const dbPath = path.join(
    path.dirname(path.resolve(brainRoot)),
    "conversation_summaries.db",
  );
  return withSqliteDb(
    dbPath,
    warnings,
    SQLITE_WARNINGS,
    new Map<string, AntigravitySummaryMeta>(),
    (db) => {
      const table = findTable(db, SUMMARY_TABLE);
      requireColumns(table, ["conversation_id"]);
      const hasWorkspaces = declaresColumn(table, "workspace_uris");
      const hasParent = declaresColumn(table, "parent_conversation_id");
      const hasDepth = declaresColumn(table, "nesting_depth");
      const hasTitle = declaresColumn(table, "title");

      const summaryColumns = ["conversation_id"];
      if (hasWorkspaces) summaryColumns.push("workspace_uris");
      if (hasParent) summaryColumns.push("parent_conversation_id");
      if (hasDepth) summaryColumns.push("nesting_depth");
      if (hasTitle) summaryColumns.push("title");

      const map = new Map<string, AntigravitySummaryMeta>();
      scanAndDiscard(
        db,
        SUMMARY_TABLE,
        (row) => {
          const id =
            typeof row.conversation_id === "string"
              ? row.conversation_id.trim()
              : "";
          if (!id) return;
          const workspaces = hasWorkspaces
            ? parseWorkspaceUris(row.workspace_uris)
            : [];
          const parentId =
            hasParent &&
            typeof row.parent_conversation_id === "string" &&
            row.parent_conversation_id.trim()
              ? row.parent_conversation_id.trim()
              : undefined;
          const nestingDepth =
            hasDepth &&
            typeof row.nesting_depth === "number" &&
            Number.isFinite(row.nesting_depth)
              ? row.nesting_depth
              : 0;
          const title =
            hasTitle && typeof row.title === "string" && row.title.trim()
              ? row.title.trim()
              : undefined;
          map.set(id, { workspaces, parentId, nestingDepth, title });
        },
        summaryColumns,
      );

      const parentsTable = db
        .listTables()
        .find((item) => item.name === "conversation_parents");
      if (
        parentsTable &&
        declaresColumn(parentsTable, "conversation_id") &&
        declaresColumn(parentsTable, "parent_id")
      ) {
        scanAndDiscard(
          db,
          "conversation_parents",
          (row) => {
            const childId =
              typeof row.conversation_id === "string"
                ? row.conversation_id.trim()
                : "";
            const parentId =
              typeof row.parent_id === "string" ? row.parent_id.trim() : "";
            if (!childId || !parentId || parentId === childId) return;
            const existing = map.get(childId);
            if (existing) {
              existing.parentId ??= parentId;
            } else {
              map.set(childId, { workspaces: [], parentId, nestingDepth: 1 });
            }
          },
          ["conversation_id", "parent_id"],
        );
      }
      return map;
    },
  );
}

export function antigravityListSessions(
  f: MemFilter,
  warnings: MemWarning[] = [],
): MemSessionInfo[] {
  const out: MemSessionInfo[] = [];
  const seen = new Set<string>();
  const headBuf = Buffer.allocUnsafe(HEAD_TAIL_BYTES);
  const tailBuf = Buffer.allocUnsafe(HEAD_TAIL_BYTES);
  let fallbackScanBuf: Buffer | undefined;
  const workspaceRootCache = new Map<string, string | undefined>();

  for (const brainRoot of antigravityBrainRoots()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(brainRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    if (entries.length === 0) continue;

    // Load summary catalog before touching transcript files so DB-marked
    // subagents and out-of-scope workspaces are skipped without any open/stat.
    const catalog = readSummaryCatalog(brainRoot, warnings);

    for (const dirEntry of entries) {
      if (!dirEntry.isDirectory()) continue;
      const id = dirEntry.name;
      const meta = catalog.get(id);
      if (meta && (meta.parentId || meta.nestingDepth > 0)) {
        continue;
      }

      const dbMatchedCwd =
        f.cwd && meta && meta.workspaces.length > 0
          ? meta.workspaces.find((ws) => sameProject(ws, f.cwd))
          : undefined;
      if (f.cwd && meta && meta.workspaces.length > 0 && !dbMatchedCwd) {
        continue;
      }

      const filePath = path.join(
        brainRoot,
        id,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const resolved = path.resolve(filePath);
      if (seen.has(resolved)) continue;

      let fd: number;
      try {
        fd = fs.openSync(filePath, "r");
      } catch {
        continue;
      }

      let statMtime: Date | undefined;
      let created: string | undefined;
      let updated: string | undefined;
      let explicitCwd: string | undefined;
      const cwdVotes = new Map<string, number>();
      let firstUserText: string | undefined;
      let hasUserInput = false;
      const needsFallbackCwd = !(meta && meta.workspaces.length > 0);
      let fileSize = 0;
      let needsFullFallback = false;

      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) continue;
        seen.add(resolved);
        statMtime = stat.mtime;
        fileSize = stat.size;
        // Fast pre-filter: a transcript untouched since before `f.since` cannot
        // overlap the requested range, avoiding JSONL parsing of old logs.
        if (f.since && statMtime.getTime() < f.since.getTime()) {
          continue;
        }
        if (fileSize === 0) continue;

        if (fileSize <= HEAD_TAIL_BYTES) {
          const n = readAtExact(fd, headBuf, fileSize, 0);
          parseJsonlBufferForward(headBuf, n, true, (entry) => {
            const ts = nonEmptyTrimmed(entry.created_at);
            if (ts && !created) created = ts;
            if (needsFallbackCwd && !explicitCwd) {
              explicitCwd = explicitCwdFromEntry(entry);
              if (!explicitCwd) {
                recordToolCwdVotes(entry, cwdVotes, workspaceRootCache);
              }
            }
            if (
              entry.type === "USER_INPUT" &&
              typeof entry.content === "string"
            ) {
              if (ts) updated = ts;
              const cleaned = cleanUserContent(entry.content);
              if (cleaned && !isBootstrapTurn(cleaned, entry.content.length)) {
                hasUserInput = true;
                firstUserText ??= cleaned;
              }
              return;
            }
            if (entry.type === "PLANNER_RESPONSE" && ts) {
              updated = ts;
            }
          });
        } else {
          const n = readAtExact(fd, headBuf, HEAD_TAIL_BYTES, 0);
          parseJsonlBufferForward(headBuf, n, false, (entry) => {
            const ts = nonEmptyTrimmed(entry.created_at);
            if (ts && !created) created = ts;
            if (needsFallbackCwd && !explicitCwd) {
              explicitCwd = explicitCwdFromEntry(entry);
              if (!explicitCwd) {
                recordToolCwdVotes(entry, cwdVotes, workspaceRootCache);
              }
            }
            if (
              entry.type === "USER_INPUT" &&
              typeof entry.content === "string"
            ) {
              const cleaned = cleanUserContent(entry.content);
              if (cleaned && !isBootstrapTurn(cleaned, entry.content.length)) {
                hasUserInput = true;
                firstUserText ??= cleaned;
              }
            }
            if (created && hasUserInput && (!needsFallbackCwd || explicitCwd)) {
              return "stop";
            }
          });
          if (!created || !hasUserInput) {
            needsFullFallback = true;
          } else {
            if (needsFallbackCwd && !explicitCwd) {
              const lastHeadNl = headBuf.lastIndexOf(NEWLINE_BYTE, n - 1);
              const scanStart = lastHeadNl === -1 ? 0 : lastHeadNl + 1;
              if (scanStart === 0) {
                cwdVotes.clear();
              }
              fallbackScanBuf ??= Buffer.allocUnsafe(MID_SCAN_CHUNK);
              explicitCwd = scanFallbackCwdFromOffset(
                fd,
                scanStart,
                fileSize,
                cwdVotes,
                workspaceRootCache,
                fallbackScanBuf,
              );
            }
            updated = findUpdatedFromTail(filePath, fileSize, fd, tailBuf);
          }
        }
      } finally {
        fs.closeSync(fd);
      }

      if (needsFullFallback) {
        explicitCwd = undefined;
        cwdVotes.clear();
        created = undefined;
        hasUserInput = false;
        firstUserText = undefined;
        readJsonl<AntigravityEntry>(filePath, (entry) => {
          const ts = nonEmptyTrimmed(entry.created_at);
          if (ts && !created) created = ts;
          if (needsFallbackCwd && !explicitCwd) {
            explicitCwd = explicitCwdFromEntry(entry);
            if (!explicitCwd) {
              recordToolCwdVotes(entry, cwdVotes, workspaceRootCache);
            }
          }
          if (
            entry.type === "USER_INPUT" &&
            typeof entry.content === "string"
          ) {
            const cleaned = cleanUserContent(entry.content);
            if (cleaned && !isBootstrapTurn(cleaned, entry.content.length)) {
              hasUserInput = true;
              firstUserText ??= cleaned;
            }
          }
          if (created && hasUserInput && (!needsFallbackCwd || explicitCwd)) {
            return "stop";
          }
        });
        if (hasUserInput && !updated) {
          let tailUpdated: string | undefined;
          readJsonlTail<AntigravityEntry>(
            filePath,
            (entry) => {
              if (
                (entry.type === "USER_INPUT" &&
                  typeof entry.content === "string") ||
                entry.type === "PLANNER_RESPONSE"
              ) {
                const ts = nonEmptyTrimmed(entry.created_at);
                if (ts) {
                  tailUpdated = ts;
                  return "stop";
                }
              }
            },
            fileSize,
          );
          updated = tailUpdated;
        }
      }

      if (!hasUserInput) continue;

      let cwd: string | undefined;
      if (meta && meta.workspaces.length > 0) {
        cwd = f.cwd ? dbMatchedCwd : meta.workspaces[0];
      } else {
        cwd = explicitCwd ?? topVotedCwd(cwdVotes);
        if (f.cwd && !sameProject(cwd, f.cwd)) continue;
      }

      if (!updated && statMtime) {
        updated = statMtime.toISOString();
      }
      if (!inRangeOverlap(created, updated, f)) continue;

      out.push({
        platform: "antigravity",
        id,
        title: deriveTitle(firstUserText) ?? meta?.title,
        cwd,
        created,
        updated,
        filePath,
      });
    }
  }

  return out;
}

const BACKSLASH_U = Buffer.from("\\u", "ascii");
const USER_INPUT_BYTES = Buffer.from('"USER_INPUT"', "ascii");
const PLANNER_RESPONSE_BYTES = Buffer.from('"PLANNER_RESPONSE"', "ascii");
const CONTENT_KEY_BYTES = Buffer.from('"content"', "ascii");
const TOOL_CALLS_BYTES = Buffer.from('"tool_calls"', "ascii");
const TASK_PY_BYTES = Buffer.from("task.py", "ascii");
const STEP_INDEX_PREFIX = Buffer.from('{"step_index":', "ascii");

function isMaybeNeededFullTranscriptLine(
  lineBuf: Uint8Array,
  neededByStep: ReadonlySet<number>,
): boolean {
  const buf = Buffer.isBuffer(lineBuf)
    ? lineBuf
    : Buffer.from(lineBuf.buffer, lineBuf.byteOffset, lineBuf.byteLength);
  if (buf.indexOf(BACKSLASH_U) !== -1) return true;
  if (buf.length > STEP_INDEX_PREFIX.length + 1) {
    let matchesPrefix = true;
    for (let i = 0; i < STEP_INDEX_PREFIX.length; i++) {
      if (buf[i] !== STEP_INDEX_PREFIX[i]) {
        matchesPrefix = false;
        break;
      }
    }
    if (matchesPrefix) {
      let val = 0;
      let i = STEP_INDEX_PREFIX.length;
      let hasDigit = false;
      while (i < buf.length) {
        const c = buf[i];
        if (c >= 0x30 && c <= 0x39) {
          val = val * 10 + (c - 0x30);
          hasDigit = true;
          i++;
        } else {
          break;
        }
      }
      if (
        hasDigit &&
        Number.isSafeInteger(val) &&
        i < buf.length &&
        (buf[i] === 0x2c || buf[i] === 0x7d) &&
        !neededByStep.has(val)
      ) {
        return false;
      }
    }
  }
  return (
    buf.indexOf(CONTENT_KEY_BYTES) !== -1 &&
    (buf.indexOf(USER_INPUT_BYTES) !== -1 ||
      buf.indexOf(PLANNER_RESPONSE_BYTES) !== -1)
  );
}

function isMaybeAntigravityLine(
  lineBuf: Uint8Array,
  includeEvents: boolean,
): boolean {
  const buf = Buffer.isBuffer(lineBuf)
    ? lineBuf
    : Buffer.from(lineBuf.buffer, lineBuf.byteOffset, lineBuf.byteLength);
  if (buf.indexOf(BACKSLASH_U) !== -1) return true;
  if (
    includeEvents &&
    buf.indexOf(TOOL_CALLS_BYTES) !== -1 &&
    buf.indexOf(TASK_PY_BYTES) !== -1
  ) {
    return true;
  }
  return (
    buf.indexOf(CONTENT_KEY_BYTES) !== -1 &&
    (buf.indexOf(USER_INPUT_BYTES) !== -1 ||
      buf.indexOf(PLANNER_RESPONSE_BYTES) !== -1)
  );
}

const antigravityDialogueLinePredicate = (lineBuf: Uint8Array): boolean =>
  isMaybeAntigravityLine(lineBuf, false);
const antigravityEventsLinePredicate = (lineBuf: Uint8Array): boolean =>
  isMaybeAntigravityLine(lineBuf, true);

export function antigravityExtractDialogue(s: MemSessionInfo): DialogueTurn[] {
  return buildAntigravityTurnsAndEvents(s, false).turns;
}

export function antigravitySearch(s: MemSessionInfo, kw: string): SearchHit {
  return searchInDialogue(antigravityExtractDialogue(s), kw);
}

export function collectAntigravityTurnsAndEvents(
  s: MemSessionInfo,
): AntigravityBuilt {
  return buildAntigravityTurnsAndEvents(s, true);
}

function collectTaskEvents(
  entry: AntigravityEntry,
  turnIndex: number,
  events: TaskPyEvent[],
): void {
  if (!Array.isArray(entry.tool_calls)) return;
  for (const call of entry.tool_calls) {
    if (call?.name !== "run_command" && call?.name !== "bash") continue;
    const args = call.args;
    if (!args || typeof args !== "object") continue;
    const command = unwrapArgString(args.CommandLine ?? args.command);
    if (!command) continue;
    for (const parsed of parseTaskPyCommandsAll(command)) {
      events.push({
        turnIndex,
        timestamp: typeof entry.created_at === "string" ? entry.created_at : "",
        ...parsed,
      });
    }
  }
}

const TRUNCATED_MARKER_RE = /<truncated \d+ bytes>/;

function isContentTruncated(entry: AntigravityEntry): boolean {
  if (
    Array.isArray(entry.truncated_fields) &&
    entry.truncated_fields.includes("content")
  ) {
    return true;
  }
  return (
    typeof entry.content === "string" &&
    TRUNCATED_MARKER_RE.test(entry.content)
  );
}

interface FullTranscriptRecord {
  type: "USER_INPUT" | "PLANNER_RESPONSE";
  content: string;
}

function loadFullTranscriptContents(
  compactPath: string,
  neededByStep: Set<number>,
  neededByLine: Set<number>,
): {
  byStep: Map<number, FullTranscriptRecord>;
  byLine: Map<number, FullTranscriptRecord>;
} {
  const byStep = new Map<number, FullTranscriptRecord>();
  const byLine = new Map<number, FullTranscriptRecord>();
  if (neededByStep.size === 0 && neededByLine.size === 0) {
    return { byStep, byLine };
  }

  const fullPath = path.join(
    path.dirname(compactPath),
    "transcript_full.jsonl",
  );
  if (!fs.existsSync(fullPath)) {
    return { byStep, byLine };
  }

  let lineNo = 0;
  const onFullEntry = (entry: AntigravityEntry): "stop" | undefined => {
    lineNo++;
    if (
      (entry.type !== "USER_INPUT" && entry.type !== "PLANNER_RESPONSE") ||
      typeof entry.content !== "string"
    ) {
      return;
    }

    const record: FullTranscriptRecord = {
      type: entry.type,
      content: entry.content,
    };
    const stepIndex =
      typeof entry.step_index === "number" ? entry.step_index : undefined;
    if (stepIndex !== undefined && neededByStep.has(stepIndex)) {
      byStep.set(stepIndex, record);
    }
    if (neededByLine.has(lineNo)) {
      byLine.set(lineNo, record);
    }

    if (
      byStep.size >= neededByStep.size &&
      byLine.size >= neededByLine.size
    ) {
      return "stop";
    }
  };
  if (neededByLine.size > 0) {
    readJsonl<AntigravityEntry>(fullPath, onFullEntry);
  } else {
    readJsonlFiltered<AntigravityEntry>(
      fullPath,
      (lineBuf) => isMaybeNeededFullTranscriptLine(lineBuf, neededByStep),
      onFullEntry,
    );
  }

  return { byStep, byLine };
}

function buildAntigravityTurnsAndEvents(
  s: MemSessionInfo,
  includeEvents: boolean,
): AntigravityBuilt {
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];
  const truncatedRefs: {
    turnIdx: number;
    role: "user" | "assistant";
    stepIndex: number | undefined;
    lineNo: number;
  }[] = [];
  const neededByStep = new Set<number>();
  const neededByLine = new Set<number>();

  let lineNo = 0;
  let needsExactLineNumbers = false;
  const collectPass = (exactLineNumbers: boolean): void => {
    turns.length = 0;
    events.length = 0;
    truncatedRefs.length = 0;
    neededByStep.clear();
    neededByLine.clear();
    lineNo = 0;

    const onEntry = (entry: AntigravityEntry): "stop" | undefined => {
      lineNo++;
      if (includeEvents) {
        collectTaskEvents(entry, turns.length, events);
      }

      const stepIndex =
        typeof entry.step_index === "number" ? entry.step_index : undefined;

      if (entry.type === "USER_INPUT" && typeof entry.content === "string") {
        const text = cleanUserContent(entry.content);
        if (text && !isBootstrapTurn(text, entry.content.length)) {
          const turnIdx = turns.length;
          turns.push({ role: "user", text });
          if (isContentTruncated(entry)) {
            if (stepIndex === undefined && !exactLineNumbers) {
              needsExactLineNumbers = true;
              return "stop";
            }
            truncatedRefs.push({ turnIdx, role: "user", stepIndex, lineNo });
            if (stepIndex !== undefined) neededByStep.add(stepIndex);
            else neededByLine.add(lineNo);
          }
        }
        return;
      }

      if (
        entry.type === "PLANNER_RESPONSE" &&
        typeof entry.content === "string"
      ) {
        const text = cleanAssistantContent(entry.content);
        if (text) {
          const turnIdx = turns.length;
          turns.push({ role: "assistant", text });
          if (isContentTruncated(entry)) {
            if (stepIndex === undefined && !exactLineNumbers) {
              needsExactLineNumbers = true;
              return "stop";
            }
            truncatedRefs.push({
              turnIdx,
              role: "assistant",
              stepIndex,
              lineNo,
            });
            if (stepIndex !== undefined) neededByStep.add(stepIndex);
            else neededByLine.add(lineNo);
          }
        }
      }
      return undefined;
    };

    if (exactLineNumbers) {
      readJsonl<AntigravityEntry>(s.filePath, onEntry);
    } else {
      readJsonlFiltered<AntigravityEntry>(
        s.filePath,
        includeEvents
          ? antigravityEventsLinePredicate
          : antigravityDialogueLinePredicate,
        onEntry,
      );
    }
  };

  collectPass(false);
  if (needsExactLineNumbers) {
    collectPass(true);
  }

  if (truncatedRefs.length > 0) {
    const { byStep, byLine } = loadFullTranscriptContents(
      s.filePath,
      neededByStep,
      neededByLine,
    );
    for (const ref of truncatedRefs) {
      const expectedType =
        ref.role === "user" ? "USER_INPUT" : "PLANNER_RESPONSE";
      const fullRecord =
        (ref.stepIndex !== undefined ? byStep.get(ref.stepIndex) : undefined) ??
        byLine.get(ref.lineNo);
      if (fullRecord?.type !== expectedType) continue;
      const hydrated =
        ref.role === "user"
          ? cleanUserContent(fullRecord.content)
          : cleanAssistantContent(fullRecord.content);
      if (hydrated) {
        const target = turns[ref.turnIdx];
        if (target) target.text = hydrated;
      }
    }
  }

  return { turns, events };
}
