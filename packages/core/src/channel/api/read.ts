import fs from "node:fs";

import {
  isCreateEvent,
  readChannelEvents as readEventsInternal,
  readChannelHeadAndTailEvents,
  type ChannelEvent,
  type ChannelEventKind,
  type ContextChannelEvent,
  type ReadChannelEventsPagination,
  type ThreadChannelEvent,
} from "../internal/store/events.js";
import {
  applyChannelTitleEvent,
  reduceChannelMetadata,
} from "../internal/store/channel-metadata.js";
import { eventsPath } from "../internal/store/paths.js";
import { isAsciiWhitespace, readAtSync } from "../internal/store/seq.js";
import {
  collectThreadTimeline,
  reduceThreads,
  type ThreadState,
} from "../internal/store/thread-state.js";
import {
  normalizeThreadKey,
  type ChannelMetadata,
  type ChannelType,
} from "../internal/store/schema.js";
import { readForumChannelEvents } from "./assert.js";
import { resolveChannelRef } from "./resolve.js";
import type { ChannelAddressOptions } from "./types.js";

/**
 * Cursor pagination options. Omitting all of them returns every event,
 * preserving the read-all default for existing callers.
 */
export interface ReadChannelEventsOptions
  extends ChannelAddressOptions,
    ReadChannelEventsPagination {}

export async function readChannelEvents(
  opts: ReadChannelEventsOptions,
): Promise<ChannelEvent[]> {
  const ref = resolveChannelRef({
    channel: opts.channel,
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  return readEventsInternal(opts.channel, ref.project, {
    ...(opts.afterSeq !== undefined ? { afterSeq: opts.afterSeq } : {}),
    ...(opts.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
}

export interface ChannelHeadTailSummary {
  name: string;
  project: string;
  createdAt?: string;
  task?: string;
  type: ChannelType;
  title?: string;
  description?: string;
  lastEventTs?: string;
  lastEventKind?: ChannelEventKind;
  totalEvents: number;
  ephemeral: boolean;
}

const HEAD_TAIL_LIMIT = 16;
const SUMMARY_SCAN_CHUNK_BYTES = 256 * 1024;
const CHANNEL_NEEDLE = Buffer.from("channel", "ascii");
const ESCAPED_U_NEEDLE = Buffer.from("\\u", "ascii");
const TITLE_NEEDLE = Buffer.from("title", "ascii");
const BRIDGE_HALF_BYTES = CHANNEL_NEEDLE.length;

function isStrictlyConsecutive(events: readonly ChannelEvent[]): boolean {
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1].seq;
    const cur = events[i].seq;
    if (
      typeof prev !== "number" ||
      typeof cur !== "number" ||
      cur !== prev + 1
    ) {
      return false;
    }
  }
  return true;
}

function lineHasTitleCandidate(
  buf: Buffer,
  start: number,
  end: number,
): boolean {
  const slice = buf.subarray(start, end);
  const hasChannel =
    slice.includes(CHANNEL_NEEDLE) || slice.includes(ESCAPED_U_NEEDLE);
  if (!hasChannel) return false;
  return slice.includes(TITLE_NEEDLE) || slice.includes(ESCAPED_U_NEEDLE);
}

function applyTitleLine(
  currentTitle: string | undefined,
  buf: Buffer,
  start: number,
  end: number,
): string | undefined {
  if (!lineHasTitleCandidate(buf, start, end)) return currentTitle;
  let s = start;
  let e = end;
  while (s < e && isAsciiWhitespace(buf[s])) s += 1;
  while (e > s && isAsciiWhitespace(buf[e - 1])) e -= 1;
  if (s >= e) return currentTitle;
  try {
    const ev = JSON.parse(buf.toString("utf-8", s, e)) as ChannelEvent;
    return applyChannelTitleEvent(currentTitle, ev);
  } catch {
    return currentTitle;
  }
}

function readFullChunk(
  fd: number,
  buf: Buffer,
  position: number,
  length: number,
): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total;
}

function countNonEmptyLinesInChunk(
  buf: Buffer,
  length: number,
  inNonEmptyLine: boolean,
): { added: number; inNonEmptyLine: boolean } {
  let added = 0;
  let active = inNonEmptyLine;
  for (let i = 0; i < length; i++) {
    const b = buf[i];
    if (b === 0x0a) {
      if (active) {
        added++;
        active = false;
      }
    } else if (!active && !isAsciiWhitespace(b)) {
      active = true;
    }
  }
  return { added, inNonEmptyLine: active };
}

function scanChannelTitleAndLines(
  filePath: string,
  fileBytes: number,
  initialTitle: string | undefined,
  countLines: boolean,
): { title: string | undefined; lineCount: number } {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(SUMMARY_SCAN_CHUNK_BYTES, fileBytes));
    const bridge = Buffer.allocUnsafe(BRIDGE_HALF_BYTES * 2);
    let prevTailLen = 0;
    let prevLineStart = 0;
    let pendingLineStart = -1;
    let title = initialTitle;
    let lineCount = 0;
    let inNonEmptyLine = false;
    let offset = 0;

    while (offset < fileBytes) {
      const toRead = Math.min(buf.length, fileBytes - offset);
      const n = readFullChunk(fd, buf, offset, toRead);
      if (n <= 0) break;

      const chunkOffset = offset;
      offset += n;

      if (countLines) {
        const res = countNonEmptyLinesInChunk(buf, n, inNonEmptyLine);
        lineCount += res.added;
        inNonEmptyLine = res.inNonEmptyLine;
      }

      const firstNl = buf.indexOf(0x0a, 0);
      const hasNlInChunk = firstNl >= 0 && firstNl < n;

      if (pendingLineStart === -1 && prevTailLen > 0) {
        const headLen = Math.min(BRIDGE_HALF_BYTES, n);
        buf.copy(bridge, prevTailLen, 0, headLen);
        const bridgeSlice = bridge.subarray(0, prevTailLen + headLen);
        if (
          bridgeSlice.includes(CHANNEL_NEEDLE) ||
          bridgeSlice.includes(ESCAPED_U_NEEDLE)
        ) {
          pendingLineStart = prevLineStart;
        }
      }

      let scanStart = 0;
      if (pendingLineStart >= 0) {
        if (hasNlInChunk) {
          const lineLen = chunkOffset + firstNl - pendingLineStart;
          if (lineLen > 0) {
            const lineBuf = readAtSync(fd, pendingLineStart, lineLen);
            title = applyTitleLine(title, lineBuf, 0, lineBuf.length);
          }
          pendingLineStart = -1;
          scanStart = firstNl + 1;
        } else {
          scanStart = n;
        }
      }

      if (scanStart < n) {
        const rest = buf.subarray(scanStart, n);
        if (
          rest.includes(CHANNEL_NEEDLE) ||
          rest.includes(ESCAPED_U_NEEDLE)
        ) {
          let lineStart = scanStart;
          while (lineStart < n) {
            const nl = buf.indexOf(0x0a, lineStart);
            if (nl < 0 || nl >= n) break;
            if (
              scanStart === 0 &&
              lineStart === 0 &&
              prevLineStart < chunkOffset
            ) {
              const fullLine = readAtSync(
                fd,
                prevLineStart,
                chunkOffset + nl - prevLineStart,
              );
              title = applyTitleLine(title, fullLine, 0, fullLine.length);
            } else {
              title = applyTitleLine(title, buf, lineStart, nl);
            }
            lineStart = nl + 1;
          }
          if (lineStart < n) {
            const tail = buf.subarray(lineStart, n);
            if (
              tail.includes(CHANNEL_NEEDLE) ||
              tail.includes(ESCAPED_U_NEEDLE)
            ) {
              pendingLineStart =
                scanStart === 0 && lineStart === 0
                  ? prevLineStart
                  : chunkOffset + lineStart;
            }
          }
        }
      }

      if (hasNlInChunk) {
        const lastNl = buf.subarray(0, n).lastIndexOf(0x0a);
        prevLineStart = chunkOffset + lastNl + 1;
      }

      if (n >= BRIDGE_HALF_BYTES) {
        buf.copy(bridge, 0, n - BRIDGE_HALF_BYTES, n);
        prevTailLen = BRIDGE_HALF_BYTES;
      } else {
        const keep = Math.min(prevTailLen, BRIDGE_HALF_BYTES - n);
        if (keep > 0) {
          bridge.copy(bridge, 0, prevTailLen - keep, prevTailLen);
        }
        buf.copy(bridge, keep, 0, n);
        prevTailLen = keep + n;
      }
    }

    if (pendingLineStart >= 0 && pendingLineStart < fileBytes) {
      const lineBuf = readAtSync(
        fd,
        pendingLineStart,
        fileBytes - pendingLineStart,
      );
      title = applyTitleLine(title, lineBuf, 0, lineBuf.length);
    }

    if (countLines && inNonEmptyLine) {
      lineCount++;
    }

    return { title, lineCount };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Summarize a channel from bounded head+tail reads without loading the
 * full event log into memory. When the file extends past the head+tail
 * window, runs a fast raw-byte chunk scan for `kind:"channel"` title
 * overrides (escape-safe via `\u`) so `title set`/`clear` updates in the
 * middle of the log are never missed.
 */
export async function summarizeChannelHeadTail(
  opts: ChannelAddressOptions,
): Promise<ChannelHeadTailSummary | null> {
  const ref = resolveChannelRef({
    channel: opts.channel,
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  const { first, tail, lastSeq, fileBytes } =
    await readChannelHeadAndTailEvents(opts.channel, ref.project, {
      tailLimit: HEAD_TAIL_LIMIT,
    });
  if (fileBytes === 0 || (first === null && tail.length === 0)) {
    return null;
  }

  const firstEvent = first && isCreateEvent(first) ? first : null;
  const lastEvent = tail.length > 0 ? tail[tail.length - 1] : first;
  const tailFirst = tail.length > 0 ? tail[0] : null;
  const tailLast = tail.length > 0 ? tail[tail.length - 1] : null;

  const covered =
    first !== null &&
    tailFirst !== null &&
    tailLast !== null &&
    typeof first.seq === "number" &&
    typeof tailFirst.seq === "number" &&
    tailFirst.seq >= first.seq &&
    tailFirst.seq <= first.seq + 1 &&
    tailLast.seq === lastSeq &&
    isStrictlyConsecutive(tail);

  let metadata: ChannelMetadata;
  let totalEvents: number;

  if (covered) {
    const events = first.seq === tailFirst.seq ? tail : [first, ...tail];
    metadata = reduceChannelMetadata(events);
    totalEvents = events.length;
  } else {
    metadata = first ? reduceChannelMetadata([first]) : { type: "chat" };
    const scan = scanChannelTitleAndLines(
      eventsPath(opts.channel, ref.project),
      fileBytes,
      metadata.title,
      true,
    );
    metadata = {
      ...metadata,
      ...(scan.title !== undefined ? { title: scan.title } : {}),
    };
    if (scan.title === undefined) delete metadata.title;
    totalEvents = scan.lineCount;
  }

  return {
    name: ref.name,
    project: ref.project,
    ...(firstEvent?.ts !== undefined ? { createdAt: firstEvent.ts } : {}),
    ...(firstEvent?.task !== undefined ? { task: firstEvent.task } : {}),
    type: metadata.type,
    ...(metadata.title !== undefined ? { title: metadata.title } : {}),
    ...(metadata.description !== undefined
      ? { description: metadata.description }
      : {}),
    ...(lastEvent?.ts !== undefined ? { lastEventTs: lastEvent.ts } : {}),
    ...(lastEvent?.kind !== undefined ? { lastEventKind: lastEvent.kind } : {}),
    totalEvents,
    ephemeral: firstEvent?.ephemeral === true,
  };
}

export async function readChannelMetadata(
  opts: ChannelAddressOptions,
): Promise<ChannelMetadata> {
  const events = await readChannelEvents(opts);
  return reduceChannelMetadata(events);
}

export async function listForumThreads(
  opts: ChannelAddressOptions,
): Promise<ThreadState[]> {
  const ref = resolveChannelRef({
    channel: opts.channel,
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  const events = await readForumChannelEvents(
    opts.channel,
    ref.project,
    "forum",
  );
  return reduceThreads(events);
}

export async function showThread(
  opts: ChannelAddressOptions & { thread: string },
): Promise<(ThreadChannelEvent | ContextChannelEvent)[]> {
  const ref = resolveChannelRef({
    channel: opts.channel,
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  const events = await readForumChannelEvents(
    opts.channel,
    ref.project,
    "thread",
  );
  return collectThreadTimeline(events, normalizeThreadKey(opts.thread));
}
