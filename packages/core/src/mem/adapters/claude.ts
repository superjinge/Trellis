/**
 * Persisted Claude Code session reader.
 *
 * Layout: `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`, with an
 * optional `<projectDir>/sessions-index.json` providing cwd / created / title.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import {
  compactionBoundaryTurn,
  stripInjectionTags,
  isBootstrapTurn,
} from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import { readJsonFile, readJsonl, readJsonlFiltered } from "../internal/jsonl.js";
import {
  CLAUDE_PROJECTS,
  claudeProjectDirFromCwd,
  resolveGitWorktreeFamily,
} from "../internal/paths.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

// ---------- loose external shapes ----------

interface ClaudeBlock {
  type?: string;
  text?: string;
  name?: unknown;
  input?: unknown;
}

interface ClaudeMessage {
  role?: string;
  content?: string | ClaudeBlock[];
}

interface ClaudeEvent {
  type?: string;
  cwd?: string;
  timestamp?: string;
  message?: ClaudeMessage;
  isCompactSummary?: boolean;
}

interface ClaudeIndexEntry {
  id?: string;
  cwd?: string;
  created?: string;
  title?: string;
}

interface ClaudeIndex {
  entries?: ClaudeIndexEntry[];
}

// ---------- list ----------

export function claudeListSessions(f: MemFilter): MemSessionInfo[] {
  if (!fs.existsSync(CLAUDE_PROJECTS)) return [];
  const out: MemSessionInfo[] = [];
  const allDirs = (): string[] =>
    fs.readdirSync(CLAUDE_PROJECTS).map((d) => path.join(CLAUDE_PROJECTS, d));
  // --cwd fast path: derive the single project dir from the cwd. If the
  // derived name does not exist on disk (e.g. Claude changed its sanitization
  // scheme), fall back to scanning every project dir — the per-session
  // `sameProject(cwd, f.cwd)` check below still scopes the results, so we never
  // silently return 0.
  const projectDirs: string[] = f.cwd
    ? (() => {
        const family = resolveGitWorktreeFamily(f.cwd);
        const derivedDirs = [
          ...new Set(family.map((root) => claudeProjectDirFromCwd(root))),
        ].filter((dir) => fs.existsSync(dir));
        return derivedDirs.length > 0 ? derivedDirs : allDirs();
      })()
    : allDirs();

  for (const dir of projectDirs) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    const indexFile = path.join(dir, "sessions-index.json");
    const index = readJsonFile<ClaudeIndex>(indexFile);
    const indexById = new Map<string, ClaudeIndexEntry>();
    for (const e of Array.isArray(index?.entries) ? index.entries : []) {
      if (typeof e.id === "string") indexById.set(e.id, e);
    }

    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const filePath = path.join(dir, e.name);
      const id = e.name.replace(/\.jsonl$/, "");
      const idx = indexById.get(id);
      let cwd: string | undefined = idx?.cwd;
      let created: string | undefined = idx?.created;
      const title: string | undefined = idx?.title;

      if (f.cwd && cwd && !sameProject(cwd, f.cwd)) continue;

      const stat = fs.statSync(filePath);
      if (f.since && stat.mtime.getTime() < f.since.getTime()) continue;
      const updated = stat.mtime.toISOString();

      if (!cwd || !created) {
        let lineCount = 0;
        let firstTimestamp: string | undefined;
        let matchedEvt: ClaudeEvent | undefined;
        readJsonl<ClaudeEvent>(filePath, (o) => {
          lineCount++;
          if (lineCount === 1) firstTimestamp = o.timestamp;
          if (typeof o.cwd === "string") {
            matchedEvt = o;
            return "stop";
          }
          if (lineCount >= 100) return "stop";
        });
        cwd = cwd ?? matchedEvt?.cwd;
        created = created ?? matchedEvt?.timestamp ?? firstTimestamp;
      }

      // Interval overlap: cross-day sessions that started before --since but
      // were still active inside the window must survive.
      if (!inRangeOverlap(created, updated, f)) continue;
      if (f.cwd && cwd && !sameProject(cwd, f.cwd)) continue;

      out.push({
        platform: "claude",
        id,
        title,
        cwd,
        created,
        updated,
        filePath,
      });
    }
  }
  return out;
}

// ---------- extract ----------

/** Pull the text out of a Claude message body, whichever shape it takes. */
function claudeText(content: string | ClaudeBlock[] | undefined): string {
  if (typeof content === "string") return stripInjectionTags(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = stripInjectionTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n\n");
}

const BACKSLASH_U = Buffer.from("\\u", "ascii");
const MESSAGE_KEY_BYTES = Buffer.from('"message"', "ascii");
const USER_BYTES = Buffer.from('"user"', "ascii");
const ASSISTANT_BYTES = Buffer.from('"assistant"', "ascii");
const COMPACT_SUMMARY_BYTES = Buffer.from('"isCompactSummary"', "ascii");
const TEXT_KEY_BYTES = Buffer.from('"text"', "ascii");
const TOOL_USE_BYTES = Buffer.from('"tool_use"', "ascii");
const TASK_PY_BYTES = Buffer.from("task.py", "ascii");
const CLAUDE_TYPE_PREFIX = Buffer.from('{"type":"', "ascii");
const MESSAGE_USER_ARRAY_BYTES = Buffer.from(
  '"message":{"role":"user","content":[',
  "ascii",
);
const CLAUDE_SKIPPED_TOP_TYPES: ReadonlySet<string> = new Set([
  "queue-operation",
  "file-history-snapshot",
  "progress",
  "system",
  "summary",
  "custom-title",
  "last-prompt",
  "attachment",
  "api-request-blob",
  "api-request-shape",
  "api-request",
  "atis-latch",
  "pr-link",
  "permission-mode",
  "mode",
]);

function isClaudeSkippedTopLevelType(buf: Buffer): boolean {
  if (buf.length < CLAUDE_TYPE_PREFIX.length + 2) return false;
  for (let i = 0; i < CLAUDE_TYPE_PREFIX.length; i++) {
    if (buf[i] !== CLAUDE_TYPE_PREFIX[i]) return false;
  }
  const end = buf.indexOf(0x22, CLAUDE_TYPE_PREFIX.length);
  if (end === -1 || end - CLAUDE_TYPE_PREFIX.length > 32) return false;
  return CLAUDE_SKIPPED_TOP_TYPES.has(
    buf.toString("ascii", CLAUDE_TYPE_PREFIX.length, end),
  );
}

function isMaybeClaudeLine(
  lineBuf: Uint8Array,
  includeEvents: boolean,
): boolean {
  const buf = Buffer.isBuffer(lineBuf)
    ? lineBuf
    : Buffer.from(lineBuf.buffer, lineBuf.byteOffset, lineBuf.byteLength);
  if (buf.indexOf(BACKSLASH_U) !== -1) return true;
  if (isClaudeSkippedTopLevelType(buf)) return false;
  const firstMsgIdx = buf.indexOf(MESSAGE_KEY_BYTES);
  if (firstMsgIdx === -1) return false;
  const hasUser = buf.indexOf(USER_BYTES) !== -1;
  const hasAssistant = buf.indexOf(ASSISTANT_BYTES) !== -1;
  if (!hasUser && !hasAssistant) return false;
  if (buf.indexOf(COMPACT_SUMMARY_BYTES) !== -1) return true;
  // Structural `tool_result` user-array guard: require the full
  // `"message":{"role":"user","content":[` structure (immune to literal
  // `"content":[` inside user text) AND ensure no other `"message"` key
  // exists anywhere on the line before OR after it (immune to nested
  // `toolUseResult.message` / trailing `extra.message`).
  if (hasUser && !hasAssistant) {
    const arrIdx = buf.indexOf(MESSAGE_USER_ARRAY_BYTES);
    if (
      arrIdx !== -1 &&
      firstMsgIdx === arrIdx &&
      buf.indexOf(MESSAGE_KEY_BYTES, arrIdx + MESSAGE_KEY_BYTES.length) === -1
    ) {
      return false;
    }
    return true;
  }
  if (!hasUser && hasAssistant) {
    if (buf.indexOf(TEXT_KEY_BYTES) !== -1) return true;
    return (
      includeEvents &&
      buf.indexOf(TOOL_USE_BYTES) !== -1 &&
      buf.indexOf(TASK_PY_BYTES) !== -1
    );
  }
  return true;
}

const claudeDialogueLinePredicate = (lineBuf: Uint8Array): boolean =>
  isMaybeClaudeLine(lineBuf, false);
const claudeEventsLinePredicate = (lineBuf: Uint8Array): boolean =>
  isMaybeClaudeLine(lineBuf, true);

export function claudeExtractDialogue(s: MemSessionInfo): DialogueTurn[] {
  // - user: type=="user" + role=="user" + content is a string
  // - assistant: type=="assistant" + role=="assistant", keep only `text` blocks
  // - thinking / tool_use blocks dropped entirely; injection tags stripped
  // - compaction: an `isCompactSummary` user event marks the boundary. Claude
  //   keeps writing to the same file, so every pre-compaction turn is still
  //   here; the summary becomes marker content instead of replacing them.
  return buildClaudeTurnsAndEvents(s, false).turns;
}

export function claudeSearch(s: MemSessionInfo, kw: string): SearchHit {
  return searchInDialogue(claudeExtractDialogue(s), kw);
}

/**
 * Single-pass scan of a Claude JSONL file that produces both the cleaned
 * dialogue turns (semantically identical to {@link claudeExtractDialogue}) and
 * the list of `task.py create|start` Bash tool_use events with their
 * `turnIndex`. Compaction keeps both `turns` and `events` — the turns those
 * indices point at are still in the pool.
 */
export function collectClaudeTurnsAndEvents(s: MemSessionInfo): {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
} {
  return buildClaudeTurnsAndEvents(s, true);
}

function buildClaudeTurnsAndEvents(
  s: MemSessionInfo,
  includeEvents: boolean,
): {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
} {
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];

  readJsonlFiltered<ClaudeEvent>(
    s.filePath,
    includeEvents ? claudeEventsLinePredicate : claudeDialogueLinePredicate,
    (obj) => {
      const t = obj.type;
      const msg = obj.message;
      if (!msg) return;
      const content = msg.content;

      if (t === "user" && obj.isCompactSummary === true) {
        turns.push(
          compactionBoundaryTurn(
            "context compacted here; the turns above are the conversation Claude summarized",
            claudeText(content),
          ),
        );
        return;
      }

      if (t === "user" && msg.role === "user") {
        if (typeof content === "string") {
          const text = stripInjectionTags(content);
          if (text && !isBootstrapTurn(text, content.length)) {
            turns.push({ role: "user", text });
          }
        }
        return;
      }

      if (
        t === "assistant" &&
        msg.role === "assistant" &&
        Array.isArray(content)
      ) {
        const parts: string[] = [];
        for (const block of content) {
          if (block.type === "text" && typeof block.text === "string") {
            const cleaned = stripInjectionTags(block.text);
            if (cleaned) parts.push(cleaned);
          } else if (includeEvents && block.type === "tool_use") {
            if (block.name !== "Bash") continue;
            const inp = block.input;
            if (!inp || typeof inp !== "object") continue;
            const command = (inp as { command?: unknown }).command;
            if (typeof command !== "string") continue;
            const parsedAll = parseTaskPyCommandsAll(command);
            for (const parsed of parsedAll) {
              const ev: TaskPyEvent = {
                action: parsed.action,
                timestamp: obj.timestamp ?? "",
                turnIndex: turns.length,
                ...(parsed.action === "create"
                  ? { slug: parsed.slug }
                  : { taskDir: parsed.taskDir }),
              };
              events.push(ev);
            }
          }
        }
        if (parts.length)
          turns.push({ role: "assistant", text: parts.join("\n\n") });
      }
    },
  );

  return { turns, events };
}
