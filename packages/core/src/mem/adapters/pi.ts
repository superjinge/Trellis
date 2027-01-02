/**
 * Persisted Pi Agent session reader.
 *
 * Layout: `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`
 * for the default store, or direct `.jsonl` files under an env/settings
 * configured custom session directory. Entries form a tree via `id` / `parentId`;
 * extraction follows the whole active branch (last entry leaf).
 *
 * Compaction: Pi writes a `compaction` entry naming the first entry it kept.
 * That is Pi's context rule, not a record of what was said — every earlier
 * entry is still on the active path. Extraction keeps the full path and renders
 * the compaction entry as a boundary marker in place.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  compactionBoundaryTurn,
  stripInjectionTags,
  isBootstrapTurn,
} from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import { readJsonlFiltered, readJsonlTail } from "../internal/jsonl.js";
import {
  PI_AGENT_DIR,
  piProjectDirFromCwd,
  piSessionRoots,
  resolveGitWorktreeFamily,
  walkDir,
} from "../internal/paths.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueRole,
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

// ---------- loose external shapes ----------

interface PiContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: unknown;
  arguments?: unknown;
  data?: unknown;
}

interface PiMessage {
  role?: string;
  content?: string | PiContentBlock[];
  command?: unknown;
  summary?: unknown;
  fromId?: unknown;
  timestamp?: unknown;
}

interface PiEntry {
  type?: string;
  version?: number;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  cwd?: string;
  message?: PiMessage;
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  name?: string;
  content?: string | PiContentBlock[];
  customType?: string;
  display?: boolean;
  fromId?: string;
}

interface PiBuilt {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
}

// ---------- list ----------

const HEAD_TAIL_BYTES = 16 * 1024;
const MID_SCAN_CHUNK = 1024 * 1024;
const EXTEND_HEAD_INITIAL = 64 * 1024;
const TAIL_RETRY_BYTES = 64 * 1024;
const TAIL_DEFAULT_MAX_SCAN_BYTES = 256 * 1024;
const NEWLINE_BYTE = 0x0a;
const OPEN_BRACE_BYTE = 0x7b;
const CLOSE_BRACE_BYTE = 0x7d;
const QUOTE_BYTE = 0x22;
const BACKSLASH_BYTE = 0x5c;
const COMMA_BYTE = 0x2c;
const BACKSLASH_U = Buffer.from("\\u", "ascii");
const TASK_PY_BYTES = Buffer.from("task.py", "ascii");
const PI_TYPE_PREFIX = Buffer.from('{"type":"', "ascii");
const PI_SESSION_TYPE_BYTES = Buffer.from("session", "ascii");
const PI_MODEL_CHANGE_BYTES = Buffer.from("model_change", "ascii");
const PI_THINKING_LEVEL_BYTES = Buffer.from("thinking_level_change", "ascii");
const PI_MESSAGE_CLOSE_BYTES = Buffer.from('message"', "ascii");
const PI_ID_KEY_PREFIX = Buffer.from('","id":"', "ascii");
const PI_PARENT_ID_KEY_PREFIX = Buffer.from(',"parentId":', "ascii");
const PI_TIMESTAMP_KEY_PREFIX = Buffer.from(',"timestamp":"', "ascii");
const PI_MESSAGE_ROLE_PREFIX = Buffer.from(',"message":{"role":"', "ascii");
const PI_NULL_BYTES = Buffer.from("null", "ascii");
const SESSION_INFO_BYTES = Buffer.from('"session_info"', "ascii");
const ROLE_USER_BYTES = Buffer.from('"role":"user"', "ascii");
const ROLE_ASSISTANT_BYTES = Buffer.from('"role":"assistant"', "ascii");
const ROLE_SYSTEM_BYTES = Buffer.from('"role":"system"', "ascii");
const ROLE_TOOL_RESULT_BYTES = Buffer.from('"role":"toolResult"', "ascii");
const ROLE_BASH_EXEC_BYTES = Buffer.from('"role":"bashExecution"', "ascii");
const ROLE_DEVELOPER_BYTES = Buffer.from('"role":"developer"', "ascii");
const ROLE_KEY_BYTES = Buffer.from('"role":', "ascii");
const IMAGE_DATA_MARKER = Buffer.from('"type":"image","data":"', "ascii");

/**
 * Strip base64 payload bytes from `"type":"image"` content blocks before
 * `JSON.parse` on huge (>16 KB) user messages. `buildTurn` ignores all
 * non-`"text"` blocks, so emptying the image `"data"` string preserves exact
 * parity while avoiding MBs of UTF-8 decode and JSON string parsing.
 * Falls back to unmodified parsing if the line fails to parse after stripping.
 */
function parsePiEntryFast(buf: Buffer, start: number, end: number): PiEntry {
  if (end - start > HEAD_TAIL_BYTES) {
    const slice = buf.subarray(start, end);
    let idx = slice.indexOf(IMAGE_DATA_MARKER);
    if (idx !== -1) {
      const parts: Buffer[] = [];
      let pos = 0;
      let stripped = false;
      while (idx !== -1) {
        const dataStart = idx + IMAGE_DATA_MARKER.length;
        const dataEnd = slice.indexOf(0x22, dataStart);
        if (dataEnd === -1) break;
        if (dataEnd - dataStart > 64) {
          parts.push(slice.subarray(pos, dataStart));
          pos = dataEnd;
          stripped = true;
        }
        idx = slice.indexOf(IMAGE_DATA_MARKER, dataEnd + 1);
      }
      if (stripped) {
        parts.push(slice.subarray(pos));
        try {
          return JSON.parse(Buffer.concat(parts).toString("utf8")) as PiEntry;
        } catch {
          /* fall through to unmodified parse */
        }
      }
    }
  }
  return JSON.parse(buf.toString("utf8", start, end)) as PiEntry;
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
 * Fast raw-byte check for Pi `session_info` lines.
 * For canonical `{"type":"..."` lines (JSON.stringify output), inspects only
 * the first 9–22 bytes and skips non-`session_info` types in O(1). Falls back
 * to scanning for `"session_info"` bytes whenever keys are spaced/reordered.
 */
function isMaybeSessionInfoLine(
  buf: Buffer,
  start: number,
  end: number,
): boolean {
  const len = end - start;
  if (len <= 0 || buf[start] !== OPEN_BRACE_BYTE) return false;
  if (
    len >= 10 &&
    buf[start + 1] === 0x22 &&
    buf[start + 2] === 0x74 &&
    buf[start + 3] === 0x79 &&
    buf[start + 4] === 0x70 &&
    buf[start + 5] === 0x65 &&
    buf[start + 6] === 0x22 &&
    buf[start + 7] === 0x3a &&
    buf[start + 8] === 0x22
  ) {
    const t0 = buf[start + 9];
    if (t0 === 0x73) {
      if (
        len >= 22 &&
        buf[start + 10] === 0x65 &&
        buf[start + 11] === 0x73 &&
        buf[start + 12] === 0x73 &&
        buf[start + 13] === 0x69 &&
        buf[start + 14] === 0x6f &&
        buf[start + 15] === 0x6e &&
        buf[start + 16] === 0x5f &&
        buf[start + 17] === 0x69 &&
        buf[start + 18] === 0x6e &&
        buf[start + 19] === 0x66 &&
        buf[start + 20] === 0x6f &&
        buf[start + 21] === 0x22
      ) {
        return true;
      }
      if (
        len >= 17 &&
        buf[start + 10] === 0x65 &&
        buf[start + 11] === 0x73 &&
        buf[start + 12] === 0x73 &&
        buf[start + 13] === 0x69 &&
        buf[start + 14] === 0x6f &&
        buf[start + 15] === 0x6e &&
        buf[start + 16] === 0x22
      ) {
        return false;
      }
    } else if (
      t0 === 0x6d || // message / model_change
      t0 === 0x63 || // compaction / custom / custom_message / context_edit
      t0 === 0x62 || // branch_summary
      t0 === 0x74 || // thinking_level_change
      t0 === 0x6c || // label
      t0 === 0x75 || // usage
      t0 === 0x64
    ) {
      return false;
    }
  }
  return buf.subarray(start, end).indexOf(SESSION_INFO_BYTES) !== -1;
}

function parseSessionInfoTitle(
  buf: Buffer,
  start: number,
  end: number,
): string | undefined {
  if (!isMaybeSessionInfoLine(buf, start, end)) return undefined;
  try {
    const entry = JSON.parse(buf.toString("utf8", start, end)) as PiEntry;
    if (
      entry.type === "session_info" &&
      typeof entry.name === "string" &&
      entry.name.trim()
    ) {
      return entry.name.trim();
    }
  } catch {
    /* skip malformed line */
  }
  return undefined;
}

function scanPiSessionInfoInRange(
  fd: number,
  startOffset: number,
  endOffset: number,
  scanBuf: Buffer,
): string | undefined {
  let latest: string | undefined;
  let pos = startOffset;
  const leftoverParts: Buffer[] = [];
  while (pos < endOffset) {
    const toRead = Math.min(scanBuf.length, endOffset - pos);
    const n = readAtExact(fd, scanBuf, toRead, pos);
    if (n === 0) break;
    pos += n;
    let from = 0;
    while (from < n) {
      const nl = scanBuf.indexOf(NEWLINE_BYTE, from);
      if (nl === -1 || nl >= n) {
        leftoverParts.push(Buffer.from(scanBuf.subarray(from, n)));
        break;
      }
      if (leftoverParts.length > 0) {
        if (nl > from) leftoverParts.push(scanBuf.subarray(from, nl));
        const full =
          leftoverParts.length === 1
            ? (leftoverParts[0] ?? Buffer.alloc(0))
            : Buffer.concat(leftoverParts);
        leftoverParts.length = 0;
        const title = parseSessionInfoTitle(full, 0, full.length);
        if (title) latest = title;
      } else {
        const title = parseSessionInfoTitle(scanBuf, from, nl);
        if (title) latest = title;
      }
      from = nl + 1;
    }
  }
  if (leftoverParts.length > 0) {
    const full =
      leftoverParts.length === 1
        ? (leftoverParts[0] ?? Buffer.alloc(0))
        : Buffer.concat(leftoverParts);
    const title = parseSessionInfoTitle(full, 0, full.length);
    if (title) latest = title;
  }
  return latest;
}

function activityMsFromEntry(entry: PiEntry): number | undefined {
  if (entry.type !== "message") return undefined;
  const role = entry.message?.role;
  if (role !== "user" && role !== "assistant") return undefined;
  return timestampMs(entry.message?.timestamp) ?? timestampMs(entry.timestamp);
}

interface PiMetaState {
  explicitTitle: string | undefined;
  fallbackTitle: string | undefined;
  hasDialogue: boolean;
  lastActivityMs: number | undefined;
}

function applyPiHeadEntry(entry: PiEntry, state: PiMetaState): void {
  if (entry.type === "session_info") {
    if (typeof entry.name === "string" && entry.name.trim()) {
      state.explicitTitle = entry.name.trim();
    }
    return;
  }
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    state.hasDialogue = true;
    return;
  }
  if (entry.type === "custom_message") {
    if (!state.hasDialogue && buildTurn("user", entry.content)) {
      state.hasDialogue = true;
    }
    return;
  }
  if (entry.type !== "message") return;
  const role = entry.message?.role;
  if (role === "branchSummary" || role === "compactionSummary") {
    state.hasDialogue = true;
    return;
  }
  if (role === "custom") {
    if (!state.hasDialogue && buildTurn("user", entry.message?.content)) {
      state.hasDialogue = true;
    }
    return;
  }
  if (role !== "user" && role !== "assistant") return;
  if (!state.hasDialogue || (role === "user" && !state.fallbackTitle)) {
    const turn = buildTurn(role, entry.message?.content);
    if (turn) {
      state.hasDialogue = true;
      if (role === "user" && !state.fallbackTitle) {
        state.fallbackTitle = deriveTitle(turn.text);
      }
    }
  }
}

function lineStartsWithTypePrefix(
  buf: Buffer,
  start: number,
  end: number,
): number {
  const len = end - start;
  if (
    len >= 10 &&
    buf[start] === OPEN_BRACE_BYTE &&
    buf[start + 1] === 0x22 &&
    buf[start + 2] === 0x74 &&
    buf[start + 3] === 0x79 &&
    buf[start + 4] === 0x70 &&
    buf[start + 5] === 0x65 &&
    buf[start + 6] === 0x22 &&
    buf[start + 7] === 0x3a &&
    buf[start + 8] === 0x22
  ) {
    return buf[start + 9] ?? -1;
  }
  return -1;
}

type PiCanonicalHeader =
  | { kind: "session" }
  | { kind: "noop"; id: string; parentId: string | null }
  | { kind: "message"; id: string; parentId: string | null; role: string };

function hasBytesAt(buf: Buffer, pos: number, end: number, needle: Buffer): boolean {
  if (pos + needle.length > end) return false;
  for (let i = 0; i < needle.length; i++) {
    if (buf[pos + i] !== needle[i]) return false;
  }
  return true;
}

/** Read an unescaped printable ASCII JSON string body starting right after `"`. */
function readPlainAsciiStringEnd(
  buf: Buffer,
  start: number,
  limit: number,
): number {
  for (let i = start; i < limit; i++) {
    const b = buf[i];
    if (b === QUOTE_BYTE) return i;
    if (b === BACKSLASH_BYTE || b < 0x20 || b >= 0x80) return -1;
  }
  return -1;
}

/**
 * Parse canonical `JSON.stringify` Pi entry headers strictly from byte 0
 * within the first 256 bytes, avoiding UTF-8 decode and `JSON.parse` on
 * non-dialogue lines while remaining immune to nested `"role":` keys or literal
 * `"message":{` inside string payloads.
 */
function parsePiCanonicalHeader(
  buf: Buffer,
  start: number,
  end: number,
): PiCanonicalHeader | null {
  const limit = Math.min(end, start + 256);
  if (!hasBytesAt(buf, start, limit, PI_TYPE_PREFIX)) return null;
  const typeStart = start + PI_TYPE_PREFIX.length;
  const typeEnd = readPlainAsciiStringEnd(buf, typeStart, limit);
  if (typeEnd === -1) return null;
  const typeLen = typeEnd - typeStart;

  if (
    typeLen === 7 &&
    hasBytesAt(buf, typeStart, typeEnd, PI_SESSION_TYPE_BYTES)
  ) {
    return { kind: "session" };
  }

  let kind: "message" | "noop" | null = null;
  if (
    typeLen === 7 &&
    buf[typeStart] === 0x6d &&
    buf[typeStart + 1] === 0x65 &&
    buf[typeStart + 2] === 0x73 &&
    buf[typeStart + 3] === 0x73 &&
    buf[typeStart + 4] === 0x61 &&
    buf[typeStart + 5] === 0x67 &&
    buf[typeStart + 6] === 0x65
  ) {
    kind = "message";
  } else if (
    (typeLen === 12 &&
      hasBytesAt(buf, typeStart, typeEnd, PI_MODEL_CHANGE_BYTES)) ||
    (typeLen === 21 &&
      hasBytesAt(buf, typeStart, typeEnd, PI_THINKING_LEVEL_BYTES))
  ) {
    kind = "noop";
  } else {
    return null;
  }

  if (!hasBytesAt(buf, typeEnd, limit, PI_ID_KEY_PREFIX)) return null;
  const idStart = typeEnd + PI_ID_KEY_PREFIX.length;
  const idEnd = readPlainAsciiStringEnd(buf, idStart, limit);
  if (idEnd === -1) return null;
  let pos = idEnd + 1;

  if (!hasBytesAt(buf, pos, limit, PI_PARENT_ID_KEY_PREFIX)) return null;
  pos += PI_PARENT_ID_KEY_PREFIX.length;
  let parentId: string | null = null;
  if (hasBytesAt(buf, pos, limit, PI_NULL_BYTES)) {
    pos += PI_NULL_BYTES.length;
  } else if (pos < limit && buf[pos] === QUOTE_BYTE) {
    const pStart = pos + 1;
    const pEnd = readPlainAsciiStringEnd(buf, pStart, limit);
    if (pEnd === -1) return null;
    parentId = buf.toString("ascii", pStart, pEnd);
    pos = pEnd + 1;
  } else {
    return null;
  }
  if (pos >= limit || (buf[pos] !== COMMA_BYTE && buf[pos] !== CLOSE_BRACE_BYTE)) {
    return null;
  }

  const id = buf.toString("ascii", idStart, idEnd);
  if (kind === "noop") {
    return { kind: "noop", id, parentId };
  }

  // Optional `"timestamp":"..."` immediately precedes `"message":{"role":"..."`.
  if (hasBytesAt(buf, pos, limit, PI_TIMESTAMP_KEY_PREFIX)) {
    const tsStart = pos + PI_TIMESTAMP_KEY_PREFIX.length;
    const tsEnd = readPlainAsciiStringEnd(buf, tsStart, limit);
    if (tsEnd === -1) return null;
    pos = tsEnd + 1;
  }
  if (!hasBytesAt(buf, pos, limit, PI_MESSAGE_ROLE_PREFIX)) return null;
  const roleStart = pos + PI_MESSAGE_ROLE_PREFIX.length;
  const roleEnd = readPlainAsciiStringEnd(buf, roleStart, limit);
  if (roleEnd === -1) return null;
  const role = buf.toString("ascii", roleStart, roleEnd);
  return { kind: "message", id, parentId, role };
}

/**
 * True when a line could be a `{"type":"message",...}` entry with
 * `role === "user" || role === "assistant"` (used to skip `toolResult` and
 * `bashExecution` without UTF-8 decode or `JSON.parse`).
 *
 * Immune to nested `"role":` keys before byte 256: returns `false` only when
 * `"type":"message"` explicitly has `"role":"toolResult"` or
 * `"role":"bashExecution"` as the message role inside top-level `"message":{`;
 * otherwise scans `full`.
 */
function isMaybeUserOrAssistantMessage(
  buf: Buffer,
  start: number,
  end: number,
): boolean {
  const full = buf.subarray(start, end);
  if (full.indexOf(BACKSLASH_U) !== -1) return true;
  const t0 = lineStartsWithTypePrefix(buf, start, end);
  if (t0 === -1) return true; // Non-canonical spacing/key order — parse safely.
  if (
    !(
      t0 === 0x6d &&
      hasBytesAt(buf, start + 9, end, PI_MESSAGE_CLOSE_BYTES)
    )
  ) {
    return false; // Not {"type":"message"
  }
  const hdr = parsePiCanonicalHeader(buf, start, end);
  if (
    hdr?.kind === "message" &&
    (hdr.role === "toolResult" || hdr.role === "bashExecution")
  ) {
    return false;
  }
  return (
    full.indexOf(ROLE_USER_BYTES) !== -1 ||
    full.indexOf(ROLE_ASSISTANT_BYTES) !== -1
  );
}

/**
 * Scan the last `maxBytes` of `fd` backward for the latest user/assistant
 * message activity timestamp, skipping non-user/assistant lines before parsing.
 */
function findActivityInTailFd(
  fd: number,
  fileSize: number,
  buf: Buffer,
  maxBytes: number,
): number | undefined {
  const len = Math.min(maxBytes, buf.length, fileSize);
  const startPos = fileSize - len;
  const n = readAtExact(fd, buf, len, startPos);
  let end = n;
  while (end > 0) {
    const nl = buf.lastIndexOf(NEWLINE_BYTE, end - 1);
    if (nl === -1 && startPos > 0) break;
    const lineStart = nl === -1 ? 0 : nl + 1;
    if (
      end > lineStart &&
      buf[lineStart] === OPEN_BRACE_BYTE &&
      isMaybeUserOrAssistantMessage(buf, lineStart, end)
    ) {
      try {
        const entry = parsePiEntryFast(buf, lineStart, end);
        const ms = activityMsFromEntry(entry);
        if (ms !== undefined) return ms;
      } catch {
        /* skip malformed line */
      }
    }
    if (nl === -1) break;
    end = nl;
  }
  return undefined;
}

/**
 * Check if a line can possibly contribute to `fallbackTitle`, `hasDialogue`, or
 * `explicitTitle` during the extended head scan — skipping megabytes of
 * `toolResult` / `assistant` payloads without decoding UTF-8 or JSON.parse.
 */
function shouldParsePiHeadLine(
  buf: Buffer,
  start: number,
  end: number,
  hasDialogue: boolean,
): boolean {
  const t0 = lineStartsWithTypePrefix(buf, start, end);
  if (t0 === 0x6d && end - start >= 18 && buf[start + 10] === 0x65) {
    // {"type":"message" — skip roles ignored by `applyPiHeadEntry` even before
    // dialogue is confirmed (e.g. 100 KB+ "role":"system" preambles).
    const probeEnd = Math.min(end, start + 256);
    const probe = buf.subarray(start, probeEnd);
    if (!hasDialogue) {
      if (
        probe.indexOf(ROLE_SYSTEM_BYTES) !== -1 ||
        probe.indexOf(ROLE_TOOL_RESULT_BYTES) !== -1 ||
        probe.indexOf(ROLE_BASH_EXEC_BYTES) !== -1 ||
        probe.indexOf(ROLE_DEVELOPER_BYTES) !== -1
      ) {
        return false;
      }
      return true;
    }
    if (probe.indexOf(ROLE_USER_BYTES) !== -1) return true;
    const roleIdx = probe.indexOf(ROLE_KEY_BYTES);
    if (roleIdx !== -1) {
      const afterColon = probe[roleIdx + 7];
      return afterColon === 0x20 || afterColon === 0x09;
    }
    return buf.subarray(start, end).indexOf(ROLE_USER_BYTES) !== -1;
  }
  if (hasDialogue) {
    return isMaybeSessionInfoLine(buf, start, end);
  }
  return true;
}

/**
 * Stream forward from `startOffset` on `fd` using progressive chunk sizes
 * (64 KB -> 128 KB -> 256 KB -> 1 MB) until both `state.hasDialogue` and
 * `state.fallbackTitle` are resolved (or EOF), returning the byte offset right
 * after the last processed complete line.
 */
function extendPiHeadScan(
  fd: number,
  startOffset: number,
  fileSize: number,
  state: PiMetaState,
  scanBuf: Buffer,
  filterCwd: string | undefined,
  currentHeader: PiEntry | undefined,
): { header: PiEntry | undefined; endOffset: number; rejected: boolean } {
  let header = currentHeader;
  let pos = startOffset;
  let processedOffset = startOffset;
  let chunkLimit = EXTEND_HEAD_INITIAL;
  const leftoverParts: Buffer[] = [];
  const handleLine = (buf: Buffer, start: number, end: number): boolean => {
    if (end <= start || buf[start] !== OPEN_BRACE_BYTE) return false;
    if (header && !shouldParsePiHeadLine(buf, start, end, state.hasDialogue)) {
      return false;
    }
    try {
      const entry = parsePiEntryFast(buf, start, end);
      if (!header) {
        header = entry;
        if (header.type !== "session") return true;
        const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
        if (filterCwd && !sameProject(cwd, filterCwd)) return true;
        return false;
      }
      applyPiHeadEntry(entry, state);
      return state.hasDialogue && state.fallbackTitle !== undefined;
    } catch {
      return false;
    }
  };

  while (pos < fileSize) {
    const toRead = Math.min(chunkLimit, scanBuf.length, fileSize - pos);
    const n = readAtExact(fd, scanBuf, toRead, pos);
    if (n === 0) break;
    const chunkStart = pos;
    pos += n;
    chunkLimit = Math.min(scanBuf.length, chunkLimit * 2);
    let from = 0;
    while (from < n) {
      const nl = scanBuf.indexOf(NEWLINE_BYTE, from);
      if (nl === -1 || nl >= n) {
        leftoverParts.push(Buffer.from(scanBuf.subarray(from, n)));
        break;
      }
      let done = false;
      if (leftoverParts.length > 0) {
        if (nl > from) leftoverParts.push(scanBuf.subarray(from, nl));
        const full =
          leftoverParts.length === 1
            ? (leftoverParts[0] ?? Buffer.alloc(0))
            : Buffer.concat(leftoverParts);
        leftoverParts.length = 0;
        done = handleLine(full, 0, full.length);
      } else {
        done = handleLine(scanBuf, from, nl);
      }
      processedOffset = chunkStart + nl + 1;
      if (done) {
        if (header && header.type !== "session") {
          return { header, endOffset: processedOffset, rejected: true };
        }
        const cwd =
          header && typeof header.cwd === "string" ? header.cwd : undefined;
        if (header && filterCwd && !sameProject(cwd, filterCwd)) {
          return { header, endOffset: processedOffset, rejected: true };
        }
        return { header, endOffset: processedOffset, rejected: false };
      }
      from = nl + 1;
    }
  }

  if (leftoverParts.length > 0) {
    const full =
      leftoverParts.length === 1
        ? (leftoverParts[0] ?? Buffer.alloc(0))
        : Buffer.concat(leftoverParts);
    handleLine(full, 0, full.length);
    processedOffset = fileSize;
  }
  return {
    header,
    endOffset: processedOffset,
    rejected:
      header !== undefined &&
      (header.type !== "session" ||
        (filterCwd !== undefined &&
          !sameProject(
            typeof header.cwd === "string" ? header.cwd : undefined,
            filterCwd,
          ))),
  };
}

function applyPiMetaEntry(entry: PiEntry, state: PiMetaState): void {
  if (entry.type === "session_info") {
    if (typeof entry.name === "string" && entry.name.trim()) {
      state.explicitTitle = entry.name.trim();
    }
    return;
  }
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    state.hasDialogue = true;
    return;
  }
  if (entry.type === "custom_message") {
    if (!state.hasDialogue && buildTurn("user", entry.content)) {
      state.hasDialogue = true;
    }
    return;
  }
  if (entry.type !== "message") return;
  const role = entry.message?.role;
  if (role === "branchSummary" || role === "compactionSummary") {
    state.hasDialogue = true;
    return;
  }
  if (role === "custom") {
    if (!state.hasDialogue && buildTurn("user", entry.message?.content)) {
      state.hasDialogue = true;
    }
    return;
  }
  if (role !== "user" && role !== "assistant") return;
  if (!state.hasDialogue || (role === "user" && !state.fallbackTitle)) {
    const turn = buildTurn(role, entry.message?.content);
    if (turn) {
      state.hasDialogue = true;
      if (role === "user" && !state.fallbackTitle) {
        state.fallbackTitle = deriveTitle(turn.text);
      }
    }
  }
  const activityMs =
    timestampMs(entry.message?.timestamp) ?? timestampMs(entry.timestamp);
  if (activityMs !== undefined) {
    state.lastActivityMs = Math.max(state.lastActivityMs ?? 0, activityMs);
  }
}

export function piListSessions(f: MemFilter): MemSessionInfo[] {
  const out: MemSessionInfo[] = [];
  const headBuf = Buffer.allocUnsafe(HEAD_TAIL_BYTES);
  const tailBuf = Buffer.allocUnsafe(HEAD_TAIL_BYTES);
  let scanBuf: Buffer | undefined;

  for (const filePath of candidateFiles(f)) {
    let fd: number;
    try {
      fd = fs.openSync(filePath, "r");
    } catch {
      continue;
    }

    let header: PiEntry | undefined;
    let statMtime: Date | undefined;
    let fileSize = 0;
    const state: PiMetaState = {
      explicitTitle: undefined,
      fallbackTitle: undefined,
      hasDialogue: false,
      lastActivityMs: undefined,
    };
    let rejected = false;
    let scanMiddleRange: [number, number] | undefined;

    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size === 0) continue;
      statMtime = stat.mtime;
      fileSize = stat.size;
      if (f.since && statMtime.getTime() < f.since.getTime()) {
        continue;
      }

      if (fileSize <= HEAD_TAIL_BYTES) {
        const n = readAtExact(fd, headBuf, fileSize, 0);
        let from = 0;
        while (from < n) {
          const nl = headBuf.indexOf(NEWLINE_BYTE, from);
          const end = nl === -1 || nl >= n ? n : nl;
          if (end > from && headBuf[from] === OPEN_BRACE_BYTE) {
            if (header) {
              const t0 = lineStartsWithTypePrefix(headBuf, from, end);
              if (
                t0 === 0x6d &&
                end - from >= 18 &&
                headBuf[from + 10] === 0x6f // model_change
              ) {
                if (nl === -1 || nl >= n) break;
                from = nl + 1;
                continue;
              }
              if (t0 === 0x74 || t0 === 0x6c || t0 === 0x75) {
                if (nl === -1 || nl >= n) break;
                from = nl + 1;
                continue;
              }
            }
            try {
              const entry = parsePiEntryFast(headBuf, from, end);
              if (!header) {
                header = entry;
                if (header.type !== "session") {
                  rejected = true;
                  break;
                }
                const cwd =
                  typeof header.cwd === "string" ? header.cwd : undefined;
                if (f.cwd && !sameProject(cwd, f.cwd)) {
                  rejected = true;
                  break;
                }
              } else {
                applyPiMetaEntry(entry, state);
              }
            } catch {
              /* skip malformed line */
            }
          }
          if (nl === -1 || nl >= n) break;
          from = nl + 1;
        }
      } else {
        const hn = readAtExact(fd, headBuf, HEAD_TAIL_BYTES, 0);
        let from = 0;
        let headEndOffset = 0;
        while (from < hn) {
          const nl = headBuf.indexOf(NEWLINE_BYTE, from);
          if (nl === -1 || nl >= hn) break;
          if (nl > from && headBuf[from] === OPEN_BRACE_BYTE) {
            if (!header) {
              try {
                const entry = parsePiEntryFast(headBuf, from, nl);
                header = entry;
                if (header.type !== "session") {
                  rejected = true;
                  break;
                }
                const cwd =
                  typeof header.cwd === "string" ? header.cwd : undefined;
                if (f.cwd && !sameProject(cwd, f.cwd)) {
                  rejected = true;
                  break;
                }
              } catch {
                /* skip malformed line */
              }
            } else if (!state.hasDialogue || !state.fallbackTitle) {
              if (shouldParsePiHeadLine(headBuf, from, nl, state.hasDialogue)) {
                try {
                  const entry = parsePiEntryFast(headBuf, from, nl);
                  applyPiHeadEntry(entry, state);
                } catch {
                  /* skip malformed line */
                }
              }
            } else {
              // Once dialogue + fallback title are resolved, scan remaining
              // complete head lines only for `session_info` renames.
              const title = parseSessionInfoTitle(headBuf, from, nl);
              if (title) state.explicitTitle = title;
            }
          }
          headEndOffset = nl + 1;
          from = nl + 1;
        }

        if (rejected) continue;
        if (!header || !state.hasDialogue || !state.fallbackTitle) {
          // Continue streaming on the same fd until header + dialogue +
          // fallbackTitle are satisfied, rather than reading the entire file.
          scanBuf ??= Buffer.allocUnsafe(MID_SCAN_CHUNK);
          const ext = extendPiHeadScan(
            fd,
            headEndOffset,
            fileSize,
            state,
            scanBuf,
            f.cwd,
            header,
          );
          header = ext.header;
          headEndOffset = ext.endOffset;
          if (ext.rejected || header?.type !== "session") {
            continue;
          }
        }

        if (!state.hasDialogue) {
          // Reached EOF without any dialogue — skip tail and middle scans.
          continue;
        }

        // Tail window on the same fd: find latest activity timestamp and any
        // `session_info` rename from EOF without parsing unrelated lines.
        const toRead = Math.min(HEAD_TAIL_BYTES, fileSize);
        const tailStart = fileSize - toRead;
        const tn = readAtExact(fd, tailBuf, toRead, tailStart);
        const firstTailNl = tailBuf.indexOf(NEWLINE_BYTE, 0);
        let tailExplicitTitle: string | undefined;
        let end = tn;
        while (end > 0) {
          const nl = tailBuf.lastIndexOf(NEWLINE_BYTE, end - 1);
          if (nl === -1 && tailStart > 0) break;
          const lineStart = nl === -1 ? 0 : nl + 1;
          if (end > lineStart && tailBuf[lineStart] === OPEN_BRACE_BYTE) {
            if (!tailExplicitTitle) {
              const title = parseSessionInfoTitle(tailBuf, lineStart, end);
              if (title) {
                tailExplicitTitle = title;
              }
            }
            if (
              state.lastActivityMs === undefined &&
              isMaybeUserOrAssistantMessage(tailBuf, lineStart, end)
            ) {
              try {
                const entry = parsePiEntryFast(tailBuf, lineStart, end);
                const ms = activityMsFromEntry(entry);
                if (ms !== undefined) state.lastActivityMs = ms;
              } catch {
                /* skip malformed line */
              }
            }
            if (tailExplicitTitle && state.lastActivityMs !== undefined) {
              break;
            }
          }
          if (nl === -1) break;
          end = nl;
        }

        if (tailExplicitTitle) {
          state.explicitTitle = tailExplicitTitle;
        } else {
          const scanEnd =
            firstTailNl !== -1 && firstTailNl < tn
              ? tailStart + firstTailNl + 1
              : fileSize;
          if (headEndOffset < scanEnd) {
            scanMiddleRange = [headEndOffset, scanEnd];
          }
        }

        if (state.lastActivityMs === undefined && fileSize > HEAD_TAIL_BYTES) {
          // Retry with 64 KB then 256 KB on the same fd before falling back to
          // `readJsonlTail`, skipping non-user/assistant lines and reopens.
          const retryBuf = (scanBuf ??= Buffer.allocUnsafe(MID_SCAN_CHUNK));
          state.lastActivityMs = findActivityInTailFd(
            fd,
            fileSize,
            retryBuf,
            TAIL_RETRY_BYTES,
          );
          if (
            state.lastActivityMs === undefined &&
            fileSize > TAIL_RETRY_BYTES
          ) {
            state.lastActivityMs = findActivityInTailFd(
              fd,
              fileSize,
              retryBuf,
              TAIL_DEFAULT_MAX_SCAN_BYTES,
            );
          }
        }
      }

      if (!rejected && scanMiddleRange) {
        scanBuf ??= Buffer.allocUnsafe(MID_SCAN_CHUNK);
        const midTitle = scanPiSessionInfoInRange(
          fd,
          scanMiddleRange[0],
          scanMiddleRange[1],
          scanBuf,
        );
        if (midTitle) state.explicitTitle = midTitle;
      }
    } finally {
      fs.closeSync(fd);
    }

    if (rejected) continue;

    if (
      header?.type === "session" &&
      state.hasDialogue &&
      state.lastActivityMs === undefined &&
      fileSize > TAIL_DEFAULT_MAX_SCAN_BYTES
    ) {
      readJsonlTail<PiEntry>(
        filePath,
        (entry) => {
          const ms = activityMsFromEntry(entry);
          if (ms !== undefined) {
            state.lastActivityMs = ms;
            return "stop";
          }
          return undefined;
        },
        fileSize,
      );
    }

    if (header?.type !== "session" || !state.hasDialogue) continue;

    const id = typeof header.id === "string" ? header.id : idFromFile(filePath);
    const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
    const updated =
      state.lastActivityMs !== undefined
        ? new Date(state.lastActivityMs).toISOString()
        : statMtime?.toISOString();
    const created =
      typeof header.timestamp === "string" ? header.timestamp : undefined;
    if (!inRangeOverlap(created, updated, f)) continue;

    out.push({
      platform: "pi",
      id,
      title: state.explicitTitle ?? state.fallbackTitle,
      cwd,
      created,
      updated,
      filePath,
    });
  }
  return out;
}

function candidateFiles(f: MemFilter): string[] {
  const defaultRoot = path.join(PI_AGENT_DIR, "sessions");
  const seen = new Set<string>();
  const out: string[] = [];

  const pushJsonlFiles = (root: string): void => {
    if (!fs.existsSync(root)) return;
    for (const file of walkDir(root)) {
      if (!file.endsWith(".jsonl")) continue;
      const normalized = path.resolve(file);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(file);
    }
  };

  const family = f.cwd ? resolveGitWorktreeFamily(f.cwd) : [];
  const roots = new Set<string>();
  if (family.length > 0) {
    for (const member of family) {
      for (const root of piSessionRoots(member)) roots.add(root);
    }
  } else {
    for (const root of piSessionRoots(f.cwd)) roots.add(root);
  }

  for (const root of roots) {
    if (f.cwd && path.resolve(root) === path.resolve(defaultRoot)) {
      for (const member of family) {
        pushJsonlFiles(piProjectDirFromCwd(member));
      }
    } else {
      pushJsonlFiles(root);
    }
  }
  return out;
}

function deriveTitle(firstUserText: string | undefined): string | undefined {
  if (!firstUserText) return undefined;
  const firstLine = firstUserText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const codepoints = Array.from(firstLine);
  return codepoints.length > 80
    ? `${codepoints.slice(0, 77).join("")}...`
    : firstLine;
}

function idFromFile(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

// ---------- extract/search/phase ----------

export function piExtractDialogue(s: MemSessionInfo): DialogueTurn[] {
  return buildPiTurnsAndEvents(s, false).turns;
}

export function piSearch(s: MemSessionInfo, kw: string): SearchHit {
  return searchInDialogue(piExtractDialogue(s), kw);
}

export function collectPiTurnsAndEvents(s: MemSessionInfo): PiBuilt {
  return buildPiTurnsAndEvents(s, true);
}

function buildPiTurnsAndEvents(
  s: MemSessionInfo,
  includeEvents: boolean,
): PiBuilt {
  const activePath = piActivePath(s.filePath, includeEvents);
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];

  for (const entry of activePath) {
    if (includeEvents) {
      collectTaskEvents(entry, turns.length, events);
    }
    const turn = turnFromEntry(entry);
    if (turn) turns.push(turn);
  }

  return { turns, events };
}

/** Walk parent links back from the last entry — the branch the session ended
 * on, in chronological order. No compaction truncation: a `compaction` entry is
 * Pi's context rule, and the entries it excluded are still on this path.
 *
 * Canonical non-dialogue lines (`toolResult`, non-event `bashExecution`,
 * `system`, `developer`, `thinking_level_change`, `model_change`) emit
 * lightweight `{ type: "noop", id, parentId }` stubs directly from the raw
 * header bytes so `parentId` chains and `leaf` selection remain 100% identical
 * without UTF-8 decoding or `JSON.parse`-ing the line body. */
function piActivePath(filePath: string, includeEvents: boolean): PiEntry[] {
  const entries: PiEntry[] = [];
  readJsonlFiltered<PiEntry>(
    filePath,
    (lineBuf) => {
      const buf = Buffer.isBuffer(lineBuf)
        ? lineBuf
        : Buffer.from(lineBuf.buffer, lineBuf.byteOffset, lineBuf.byteLength);
      if (buf.indexOf(BACKSLASH_U) !== -1) return true;
      if (buf.length === 0 || buf[buf.length - 1] !== CLOSE_BRACE_BYTE) {
        return true;
      }
      const hdr = parsePiCanonicalHeader(buf, 0, buf.length);
      if (!hdr) return true;
      if (hdr.kind === "session") return false;
      if (hdr.kind === "noop") {
        entries.push({
          type: "noop",
          id: hdr.id,
          parentId: hdr.parentId ?? undefined,
        });
        return false;
      }
      if (
        hdr.role === "toolResult" ||
        hdr.role === "system" ||
        hdr.role === "developer" ||
        (hdr.role === "bashExecution" &&
          (!includeEvents || buf.indexOf(TASK_PY_BYTES) === -1))
      ) {
        entries.push({
          type: "noop",
          id: hdr.id,
          parentId: hdr.parentId ?? undefined,
        });
        return false;
      }
      return true;
    },
    (entry) => {
      if (entry.type === "session") return;
      if (typeof entry.id !== "string") return;
      entries.push(entry);
    },
  );
  if (entries.length === 0) return [];

  const byId = new Map<string, PiEntry>();
  for (const entry of entries) {
    if (typeof entry.id === "string") byId.set(entry.id, entry);
  }

  const leaf = entries[entries.length - 1];
  if (!leaf) return [];
  const activePath: PiEntry[] = [];
  let current: PiEntry | undefined = leaf;
  const seen = new Set<string>();
  while (current) {
    if (typeof current.id !== "string" || seen.has(current.id)) break;
    seen.add(current.id);
    activePath.unshift(current);
    current =
      typeof current.parentId === "string"
        ? byId.get(current.parentId)
        : undefined;
  }
  return activePath;
}

function turnFromEntry(entry: PiEntry): DialogueTurn | null {
  if (entry.type === "compaction") {
    return compactionBoundary(entry.summary);
  }
  if (entry.type === "branch_summary") {
    return syntheticTurn("[branch summary]", entry.summary);
  }
  if (entry.type === "custom_message") {
    return buildTurn("user", entry.content);
  }
  if (entry.type !== "message") return null;

  const msg = entry.message;
  if (!msg) return null;
  switch (msg.role) {
    case "user":
      return buildTurn("user", msg.content);
    case "assistant":
      return buildTurn("assistant", msg.content);
    case "custom":
      return buildTurn("user", msg.content);
    case "branchSummary":
      return syntheticTurn("[branch summary]", msg.summary);
    case "compactionSummary":
      return compactionBoundary(msg.summary);
    default:
      return null;
  }
}

function compactionBoundary(raw: unknown): DialogueTurn {
  const summary = typeof raw === "string" ? stripInjectionTags(raw) : "";
  return compactionBoundaryTurn(
    "context compacted here; the turns above stayed on the active branch",
    summary,
  );
}

function syntheticTurn(prefix: string, raw: unknown): DialogueTurn | null {
  if (typeof raw !== "string") return null;
  const text = stripInjectionTags(raw);
  if (!text) return null;
  return { role: "user", text: `${prefix}\n${text}` };
}

function buildTurn(
  role: DialogueRole,
  content: string | PiContentBlock[] | undefined,
): DialogueTurn | null {
  const parts: string[] = [];
  let totalRaw = 0;

  if (typeof content === "string") {
    totalRaw = content.length;
    const cleaned = stripInjectionTags(content);
    if (cleaned) parts.push(cleaned);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      totalRaw += block.text.length;
      const cleaned = stripInjectionTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }

  if (parts.length === 0) return null;
  const merged = parts.join("\n\n");
  if (isBootstrapTurn(merged, totalRaw)) return null;
  return { role, text: merged };
}

function collectTaskEvents(
  entry: PiEntry,
  turnIndex: number,
  events: TaskPyEvent[],
): void {
  if (entry.type !== "message") return;
  const msg = entry.message;
  if (!msg) return;

  if (msg.role === "bashExecution" && typeof msg.command === "string") {
    pushTaskEvents(msg.command, entry.timestamp, turnIndex, events);
    return;
  }

  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (block.type !== "toolCall") continue;
    if (typeof block.name !== "string") continue;
    const toolName = block.name.toLowerCase();
    if (toolName !== "bash" && toolName !== "shell") continue;
    const args = block.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) continue;
    const command = (args as { command?: unknown }).command;
    if (typeof command !== "string") continue;
    pushTaskEvents(command, entry.timestamp, turnIndex, events);
  }
}

function pushTaskEvents(
  command: string,
  timestamp: string | undefined,
  turnIndex: number,
  events: TaskPyEvent[],
): void {
  const parsedAll = parseTaskPyCommandsAll(command);
  for (const parsed of parsedAll) {
    const ev: TaskPyEvent = {
      action: parsed.action,
      timestamp: timestamp ?? "",
      turnIndex,
      ...(parsed.action === "create"
        ? { slug: parsed.slug }
        : { taskDir: parsed.taskDir }),
    };
    events.push(ev);
  }
}
