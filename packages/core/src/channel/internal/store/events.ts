import fs from "node:fs";
import fsp from "node:fs/promises";

import { withLock } from "./lock.js";
import {
  channelDir,
  eventsPath,
  lockPath,
  seqSidecarPath,
} from "./paths.js";
import {
  isAsciiWhitespace,
  readAtSync,
  readLastJsonlSeqFd,
  reconcileSeq,
  truncateAndReadLastSeqFd,
  truncateIncompleteTailFd,
  writeSidecarSync,
} from "./seq.js";
import type {
  ChannelType,
  ContextEntry,
  ContextMutationAction,
  ContextTarget,
  EventOrigin,
  InboxPolicy,
  ThreadAction,
} from "./schema.js";
import { parseEventOrigin } from "./schema.js";

export type ChannelEventKind =
  | "create"
  | "join"
  | "leave"
  | "message"
  | "thread"
  | "context"
  | "channel"
  | "spawned"
  | "killed"
  | "respawned"
  | "progress"
  | "done"
  | "error"
  | "waiting"
  | "awake"
  | "undeliverable"
  | "interrupt_requested"
  | "turn_started"
  | "turn_finished"
  | "interrupted"
  | "supervisor_warning";

export const CHANNEL_EVENT_KINDS: ReadonlySet<ChannelEventKind> = new Set([
  "create",
  "join",
  "leave",
  "message",
  "thread",
  "context",
  "channel",
  "spawned",
  "killed",
  "respawned",
  "progress",
  "done",
  "error",
  "waiting",
  "awake",
  "undeliverable",
  "interrupt_requested",
  "turn_started",
  "turn_finished",
  "interrupted",
  "supervisor_warning",
]);

export function parseChannelKind(
  v: string | undefined,
): ChannelEventKind | undefined {
  if (v === undefined) return undefined;
  if (!CHANNEL_EVENT_KINDS.has(v as ChannelEventKind)) {
    throw new Error(
      `Invalid --kind '${v}'. Must be one of: ${[...CHANNEL_EVENT_KINDS].join(", ")}`,
    );
  }
  return v as ChannelEventKind;
}

/**
 * Parse a CSV of event kinds into a typed list. Each member is validated
 * through {@link parseChannelKind} so the single-value error message and
 * whitelist remain the SOT. Returns `undefined` when input is undefined
 * or contains no non-empty members.
 */
export function parseChannelKinds(
  v: string | undefined,
): ChannelEventKind[] | undefined {
  if (v === undefined) return undefined;
  const parts = v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  const out: ChannelEventKind[] = [];
  const seen = new Set<ChannelEventKind>();
  for (const part of parts) {
    const parsed = parseChannelKind(part);
    if (parsed === undefined) continue;
    if (seen.has(parsed)) continue;
    seen.add(parsed);
    out.push(parsed);
  }
  return out;
}

export interface BaseChannelEvent<
  K extends ChannelEventKind = ChannelEventKind,
> {
  seq: number;
  ts: string;
  kind: K;
  by: string;
  idempotencyKey?: string;
  to?: string | string[];
  origin?: EventOrigin;
  meta?: Record<string, unknown>;
  [extra: string]: unknown;
}

export interface CreateChannelEvent extends BaseChannelEvent<"create"> {
  cwd?: string;
  task?: string;
  /**
   * Stored channel type. May carry the legacy `"thread"` / `"threads"`
   * values on old event logs — `reduceChannelMetadata` does NOT upgrade
   * those to `"forum"`; they project to `"chat"`.
   */
  type?: ChannelType | "thread" | "threads";
  description?: string;
  /** Canonical context entries. */
  context?: ContextEntry[];
  /**
   * Legacy alias kept for compatibility with channels created before
   * `context` was the canonical field.
   *
   * @deprecated
   */
  linkedContext?: ContextEntry[];
  labels?: string[];
  ephemeral?: boolean;
}

export interface MessageChannelEvent extends BaseChannelEvent<"message"> {
  text?: string;
}

export interface ThreadChannelEvent extends BaseChannelEvent<"thread"> {
  action?: ThreadAction;
  thread: string;
  title?: string;
  text?: string;
  description?: string;
  status?: string;
  labels?: string[];
  assignees?: string[];
  summary?: string;
  context?: ContextEntry[];
  /** Legacy alias on old event logs. */
  linkedContext?: ContextEntry[];
  /** Rename target (action === "rename"). */
  newThread?: string;
}

export interface ContextChannelEvent extends BaseChannelEvent<"context"> {
  target: ContextTarget;
  action: ContextMutationAction;
  context: ContextEntry[];
  thread?: string;
}

export interface ChannelMetadataEvent extends BaseChannelEvent<"channel"> {
  action: "title";
  title?: string | null;
}

export interface SpawnedChannelEvent extends BaseChannelEvent<"spawned"> {
  as?: string;
  provider?: string;
  pid?: number;
  agent?: string;
  files?: string[];
  manifests?: string[];
  /**
   * Inbox delivery policy selected at spawn. Durable worker state — the
   * worker registry projects `spawned` events without this field as
   * `explicitOnly`.
   */
  inboxPolicy?: InboxPolicy;
}

export interface KilledChannelEvent extends BaseChannelEvent<"killed"> {
  /**
   * Why the worker was killed. Well-known supervisor / CLI reasons:
   * `"explicit-kill"` (CLI `channel kill` or signal),
   * `"timeout"` (explicit `--timeout`), `"crash"` (post-spawn worker
   * error — projected to the `crashed` lifecycle), and
   * `"idle-timeout"` (OOM-guard idle TTL). Additional string values may
   * appear from custom runtimes; consumers should treat unknown reasons
   * as opaque.
   */
  reason?: string;
  signal?: string;
  /** Worker the kill targeted (when written by the CLI kill path). */
  worker?: string;
  timeout_ms?: number;
  /** Idle TTL in ms that the worker exceeded, when `reason="idle-timeout"`. */
  idle_timeout_ms?: number;
}

export interface DoneChannelEvent extends BaseChannelEvent<"done"> {
  duration_ms?: number;
  exit_code?: number;
  synthesized?: boolean;
}

export interface ErrorChannelEvent extends BaseChannelEvent<"error"> {
  message?: string;
  provider?: string;
  synthesized?: boolean;
  exit_code?: number;
  exit_signal?: string;
}

export interface ProgressChannelEvent extends BaseChannelEvent<"progress"> {
  detail?: Record<string, unknown>;
}

/** Why a worker interrupt was requested. */
export type InterruptReason = "user" | "system" | "timeout" | "superseded";

/** How an interrupt was attempted by the worker runtime. */
export type InterruptMethod = "provider" | "stdin" | "signal" | "none";

/** Result of an interrupt attempt as reported by the worker runtime. */
export type InterruptOutcome =
  | "interrupted"
  | "queued"
  | "unsupported"
  | "no-active-turn"
  | "failed";

/** Why a message could not be delivered to a targeted worker. */
export type UndeliverableReason = "worker-terminal" | "worker-unknown";

export interface UndeliverableChannelEvent
  extends BaseChannelEvent<"undeliverable"> {
  targetWorker: string;
  messageSeq: number;
  reason: UndeliverableReason;
}

export interface InterruptRequestedChannelEvent
  extends BaseChannelEvent<"interrupt_requested"> {
  worker: string;
  turnId?: string;
  reason?: InterruptReason;
  message?: string;
}

export interface TurnStartedChannelEvent
  extends BaseChannelEvent<"turn_started"> {
  worker: string;
  /**
   * Durable link to the channel `message` event seq that initiated this
   * turn. The worker registry uses this as the "consumed" marker for
   * pending-message projection.
   */
  inputSeq: number;
  turnId?: string;
}

export interface TurnFinishedChannelEvent
  extends BaseChannelEvent<"turn_finished"> {
  worker: string;
  inputSeq?: number;
  turnId?: string;
  outcome?: "done" | "error" | "aborted";
}

export interface InterruptedChannelEvent
  extends BaseChannelEvent<"interrupted"> {
  worker: string;
  turnId?: string;
  reason?: InterruptReason;
  method: InterruptMethod;
  outcome: InterruptOutcome;
  message?: string;
}

/** Reason for a supervisor pre-terminal warning event. */
export type SupervisorWarningReason = "approaching_timeout";

/**
 * Pre-timeout observability event. Emitted at most once per worker run.
 * Not part of {@link MEANINGFUL_EVENT_KINDS} so plain `wait` does not
 * wake on it; explicit `--kind supervisor_warning` does match.
 */
export interface SupervisorWarningChannelEvent
  extends BaseChannelEvent<"supervisor_warning"> {
  worker: string;
  reason: SupervisorWarningReason;
  timeout_ms: number;
  remaining_ms: number;
}

export type GenericChannelEvent = BaseChannelEvent<
  Exclude<
    ChannelEventKind,
    | "create"
    | "message"
    | "thread"
    | "context"
    | "channel"
    | "spawned"
    | "killed"
    | "done"
    | "error"
    | "progress"
    | "undeliverable"
    | "interrupt_requested"
    | "turn_started"
    | "turn_finished"
    | "interrupted"
    | "supervisor_warning"
  >
>;

export type ChannelEvent =
  | CreateChannelEvent
  | MessageChannelEvent
  | ThreadChannelEvent
  | ContextChannelEvent
  | ChannelMetadataEvent
  | SpawnedChannelEvent
  | KilledChannelEvent
  | DoneChannelEvent
  | ErrorChannelEvent
  | ProgressChannelEvent
  | UndeliverableChannelEvent
  | InterruptRequestedChannelEvent
  | TurnStartedChannelEvent
  | TurnFinishedChannelEvent
  | InterruptedChannelEvent
  | SupervisorWarningChannelEvent
  | GenericChannelEvent;

export function isCreateEvent(ev: ChannelEvent): ev is CreateChannelEvent {
  return ev.kind === "create";
}

export function isThreadEvent(ev: ChannelEvent): ev is ThreadChannelEvent {
  return ev.kind === "thread" && typeof ev.thread === "string";
}

export function isContextEvent(ev: ChannelEvent): ev is ContextChannelEvent {
  return ev.kind === "context";
}

export function isChannelMetadataEvent(
  ev: ChannelEvent,
): ev is ChannelMetadataEvent {
  return ev.kind === "channel";
}

export async function ensureChannelDir(
  name: string,
  project?: string,
): Promise<string> {
  const dir = channelDir(name, project);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Read the last committed seq for a channel. Uses the same reconcile
 * path as `appendEvent` so callers that need a snapshot do not see a
 * stale sidecar.
 */
export async function readLastSeq(
  name: string,
  project?: string,
): Promise<number> {
  const file = eventsPath(name, project);
  if (!fs.existsSync(file)) return 0;
  return reconcileSeq(file, seqSidecarPath(name, project));
}

export interface AppendablePartial {
  kind: ChannelEventKind;
  by: string;
  ts?: string;
  idempotencyKey?: string;
  [extra: string]: unknown;
}

const EMPTY_BUF = Buffer.alloc(0);
const READ_PAGE_CHUNK_BYTES = 64 * 1024;
const HEAD_SCAN_CHUNK_BYTES = 8 * 1024;
const DEFAULT_HEAD_TAIL_LIMIT = 16;
const ESCAPED_U_BUF = Buffer.from("\\u", "ascii");
const ESCAPED_SLASH_BUF = Buffer.from("\\/", "ascii");
const IDEMPOTENCY_FIELD_BUF = Buffer.from('"idempotencyKey"', "ascii");

function ensureChannelDirSync(name: string, project?: string): string {
  const dir = channelDir(name, project);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return dir;
    if (code === "ENOENT") {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    throw err;
  }
  return dir;
}

function writeAllSync(fd: number, text: string): void {
  const buf = Buffer.from(text, "utf-8");
  let offset = 0;
  while (offset < buf.length) {
    offset += fs.writeSync(fd, buf, offset, buf.length - offset);
  }
}

function parseEventLine(
  buf: Buffer,
  start: number,
  end: number,
): ChannelEvent | null {
  let s = start;
  let e = end;
  while (s < e && isAsciiWhitespace(buf[s])) s += 1;
  while (e > s && isAsciiWhitespace(buf[e - 1])) e -= 1;
  if (s >= e) return null;
  try {
    return JSON.parse(buf.toString("utf-8", s, e)) as ChannelEvent;
  } catch {
    return null;
  }
}

function isPlainAsciiKey(key: string): boolean {
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    // Reject non-ASCII, control chars, '"' (0x22), and '\' (0x5c).
    if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) {
      return false;
    }
  }
  return true;
}

function checkIdempotentEvent(
  ev: ChannelEvent,
  key: string,
  kind: ChannelEventKind,
): ChannelEvent | undefined {
  if (ev.idempotencyKey !== key) return undefined;
  if (ev.kind !== kind) {
    throw new Error(
      `Idempotency key '${key}' was already used for ${ev.kind}; cannot reuse it for ${kind}`,
    );
  }
  return ev;
}

function findIdempotentEventFd(
  fd: number,
  size: number,
  partial: AppendablePartial,
): ChannelEvent | undefined {
  const key = partial.idempotencyKey;
  if (key === undefined || size === 0) return undefined;

  const plainKey = isPlainAsciiKey(key);
  const keyBuf = plainKey ? Buffer.from(key, "ascii") : null;
  const checkSlash = plainKey && key.includes("/");

  const mayMatchSlice = (slice: Buffer): boolean => {
    if (slice.includes(ESCAPED_U_BUF)) return true;
    if (keyBuf !== null) {
      if (slice.includes(keyBuf)) return true;
      return checkSlash && slice.includes(ESCAPED_SLASH_BUF);
    }
    return slice.includes(IDEMPOTENCY_FIELD_BUF);
  };

  const scanLine = (
    buf: Buffer,
    start: number,
    end: number,
  ): ChannelEvent | undefined => {
    const slice = buf.subarray(start, end);
    if (!mayMatchSlice(slice)) return undefined;
    const ev = parseEventLine(buf, start, end);
    if (ev === null) return undefined;
    return checkIdempotentEvent(ev, key, partial.kind);
  };

  let carry: Buffer = EMPTY_BUF;
  let offset = 0;

  while (offset < size) {
    const chunk = readAtSync(
      fd,
      offset,
      Math.min(READ_PAGE_CHUNK_BYTES, size - offset),
    );
    if (chunk.length === 0) break;
    offset += chunk.length;

    let pos = 0;
    if (carry.length > 0) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl < 0) {
        carry = Buffer.concat([carry, chunk]);
        continue;
      }
      const line = Buffer.concat([carry, chunk.subarray(0, firstNl)]);
      carry = EMPTY_BUF;
      const hit = scanLine(line, 0, line.length);
      if (hit !== undefined) return hit;
      pos = firstNl + 1;
    }

    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < pos) {
      carry = chunk.subarray(pos);
      continue;
    }

    // Whole-chunk SIMD pre-filter only covers complete lines inside [pos, lastNl).
    const complete = chunk.subarray(pos, lastNl);
    if (mayMatchSlice(complete)) {
      let lineStart = pos;
      while (lineStart <= lastNl) {
        const nl = chunk.indexOf(0x0a, lineStart);
        if (nl < 0 || nl > lastNl) break;
        const hit = scanLine(chunk, lineStart, nl);
        if (hit !== undefined) return hit;
        lineStart = nl + 1;
      }
    }
    carry = chunk.subarray(lastNl + 1);
  }

  if (carry.length > 0) {
    return scanLine(carry, 0, carry.length);
  }
  return undefined;
}

function readAllEventsFromBuffer(buf: Buffer): ChannelEvent[] {
  const events: ChannelEvent[] = [];
  let lineStart = 0;
  while (lineStart < buf.length) {
    const nl = buf.indexOf(0x0a, lineStart);
    const lineEnd = nl >= 0 ? nl : buf.length;
    const ev = parseEventLine(buf, lineStart, lineEnd);
    if (ev !== null) events.push(ev);
    if (nl < 0) break;
    lineStart = nl + 1;
  }
  return events;
}

function readAllEventsFd(fd: number, size: number): ChannelEvent[] {
  if (size === 0) return [];
  return readAllEventsFromBuffer(readAtSync(fd, 0, size));
}

async function appendEventCore(
  name: string,
  partial: AppendablePartial,
  project: string | undefined,
  guard?: (events: ChannelEvent[]) => void,
): Promise<ChannelEvent> {
  validateEventBase(partial);
  ensureChannelDirSync(name, project);
  const jsonl = eventsPath(name, project);
  const sidecar = seqSidecarPath(name, project);
  return withLock(lockPath(name, project), () => {
    const fd = fs.openSync(jsonl, "a+", 0o600);
    try {
      const stat = fs.fstatSync(fd);
      let lastSeq: number;
      if (guard !== undefined) {
        const size = truncateIncompleteTailFd(fd, stat.size);
        const allEvents = readAllEventsFd(fd, size);
        const existing = findIdempotentEvent(allEvents, partial);
        if (existing !== undefined) return existing;
        guard(allEvents);
        lastSeq = readLastJsonlSeqFd(fd, size, jsonl);
      } else if (partial.idempotencyKey !== undefined) {
        const size = truncateIncompleteTailFd(fd, stat.size);
        const existing = findIdempotentEventFd(fd, size, partial);
        if (existing !== undefined) return existing;
        lastSeq = readLastJsonlSeqFd(fd, size, jsonl);
      } else {
        lastSeq = truncateAndReadLastSeqFd(fd, stat.size, jsonl).lastSeq;
      }

      const event = {
        ...partial,
        seq: lastSeq + 1,
        ts: partial.ts ?? new Date().toISOString(),
      } as ChannelEvent;
      writeAllSync(fd, JSON.stringify(event) + "\n");
      writeSidecarSync(sidecar, event.seq);
      return event;
    } finally {
      fs.closeSync(fd);
    }
  });
}

/**
 * Append a channel event atomically under the channel lock.
 *
 * Internally truncates a torn JSONL tail (missing final newline), then
 * computes the next seq from the JSONL tail on the same FD and updates
 * the `.seq` sidecar atomically. A torn tail must never reset `seq` to 1
 * or glue the next record onto the incomplete line.
 *
 * @internal Trellis CLI-internal write primitive — downstream consumers
 *   must go through the typed mutation APIs (`createChannel`,
 *   `sendMessage`, etc.).
 */
export async function appendEventWithGuard(
  name: string,
  partial: AppendablePartial,
  project: string | undefined,
  guard?: (events: ChannelEvent[]) => void,
): Promise<ChannelEvent> {
  return appendEventCore(name, partial, project, guard);
}

/**
 * Fast single-FD append path that skips full-file scans when no custom
 * guard or idempotency key is provided. If `partial.idempotencyKey` is
 * present, delegates to {@link appendEventWithGuard} so idempotency
 * invariants cannot be bypassed.
 */
export async function appendEventFast(
  name: string,
  partial: AppendablePartial,
  project?: string,
): Promise<ChannelEvent> {
  if (partial.idempotencyKey !== undefined) {
    return appendEventWithGuard(name, partial, project);
  }
  return appendEventCore(name, partial, project);
}

export async function appendEvent(
  name: string,
  partial: AppendablePartial,
  project?: string,
): Promise<ChannelEvent> {
  return appendEventFast(name, partial, project);
}

function findIdempotentEvent(
  events: ChannelEvent[],
  partial: AppendablePartial,
): ChannelEvent | undefined {
  const key = partial.idempotencyKey;
  if (key === undefined) return undefined;

  for (const ev of events) {
    const hit = checkIdempotentEvent(ev, key, partial.kind);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function validateEventBase(partial: AppendablePartial): void {
  const key = partial.idempotencyKey;
  if (key?.trim().length === 0) {
    throw new Error("idempotencyKey must be a non-empty string");
  }
  const origin = partial.origin;
  if (origin !== undefined) {
    parseEventOrigin(typeof origin === "string" ? origin : String(origin));
  }
  const meta = partial.meta;
  if (
    meta !== undefined &&
    (meta === null || typeof meta !== "object" || Array.isArray(meta))
  ) {
    throw new Error("meta must be a plain JSON object");
  }
}

/**
 * Cursor pagination options for {@link readChannelEvents}. When no field
 * is set the reader returns every event (compatibility default).
 */
export interface ReadChannelEventsPagination {
  /** Return events with `seq > afterSeq`, ascending. */
  afterSeq?: number;
  /** Return events with `seq < beforeSeq`, ascending. */
  beforeSeq?: number;
  /**
   * Cap the page size. With a cursor, caps the page. Without a cursor,
   * returns the latest N events in ascending seq order.
   */
  limit?: number;
}

/** Default page size applied when a cursor is present but `limit` is not. */
export const DEFAULT_CURSOR_PAGE_SIZE = 200;

function collectEventsBackwardFromBuffer(
  buf: Buffer,
  collected: ChannelEvent[],
  limit: number,
  beforeSeq?: number,
): void {
  let end = buf.length;
  while (end > 0 && collected.length < limit) {
    const nl = buf.lastIndexOf(0x0a, end - 1);
    const lineStart = nl >= 0 ? nl + 1 : 0;
    const ev = parseEventLine(buf, lineStart, end);
    if (ev !== null && (beforeSeq === undefined || ev.seq < beforeSeq)) {
      collected.push(ev);
    }
    end = nl;
  }
}

function readLastEventsBackwardFd(
  fd: number,
  endOffset: number,
  limit: number,
  beforeSeq?: number,
): ChannelEvent[] {
  if (limit === 0 || endOffset <= 0) return [];
  const collected: ChannelEvent[] = [];
  let carry: Buffer = EMPTY_BUF;
  let offset = endOffset;

  while (offset > 0 && collected.length < limit) {
    const start = Math.max(0, offset - READ_PAGE_CHUNK_BYTES);
    const chunk = readAtSync(fd, start, offset - start);
    if (chunk.length === 0) break;

    let complete: Buffer;
    if (start > 0) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl < 0) {
        carry = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
        offset = start;
        continue;
      }
      complete =
        carry.length > 0
          ? Buffer.concat([chunk.subarray(firstNl + 1), carry])
          : chunk.subarray(firstNl + 1);
      carry = chunk.subarray(0, firstNl);
    } else {
      complete = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      carry = EMPTY_BUF;
    }

    collectEventsBackwardFromBuffer(complete, collected, limit, beforeSeq);
    offset = start;
  }

  if (carry.length > 0 && collected.length < limit) {
    collectEventsBackwardFromBuffer(carry, collected, limit, beforeSeq);
  }

  collected.reverse();
  return collected;
}

function readFirstValidEventFd(
  fd: number,
  fileSize: number,
): ChannelEvent | null {
  if (fileSize === 0) return null;
  let carry: Buffer = EMPTY_BUF;
  let offset = 0;
  let chunkSize = HEAD_SCAN_CHUNK_BYTES;

  while (offset < fileSize) {
    const chunk = readAtSync(fd, offset, Math.min(chunkSize, fileSize - offset));
    if (chunk.length === 0) break;
    offset += chunk.length;
    chunkSize = READ_PAGE_CHUNK_BYTES;

    const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    let lineStart = 0;
    while (lineStart < buf.length) {
      const nl = buf.indexOf(0x0a, lineStart);
      if (nl < 0) break;
      const ev = parseEventLine(buf, lineStart, nl);
      if (ev !== null) return ev;
      lineStart = nl + 1;
    }
    carry = buf.subarray(lineStart);
  }

  if (carry.length > 0) {
    return parseEventLine(carry, 0, carry.length);
  }
  return null;
}

function readEventsForwardFromOffsetFd(
  fd: number,
  fileSize: number,
  startOffset: number,
  afterSeq: number,
  cap: number,
): ChannelEvent[] {
  if (cap === 0 || startOffset >= fileSize) return [];
  const events: ChannelEvent[] = [];
  let carry: Buffer = EMPTY_BUF;
  let offset = startOffset;

  while (offset < fileSize && events.length < cap) {
    const chunk = readAtSync(
      fd,
      offset,
      Math.min(READ_PAGE_CHUNK_BYTES, fileSize - offset),
    );
    if (chunk.length === 0) break;
    offset += chunk.length;

    const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    let lineStart = 0;
    while (lineStart < buf.length && events.length < cap) {
      const nl = buf.indexOf(0x0a, lineStart);
      if (nl < 0) break;
      const ev = parseEventLine(buf, lineStart, nl);
      if (ev !== null && ev.seq > afterSeq) events.push(ev);
      lineStart = nl + 1;
    }
    carry = buf.subarray(lineStart);
  }

  if (carry.length > 0 && events.length < cap) {
    const ev = parseEventLine(carry, 0, carry.length);
    if (ev !== null && ev.seq > afterSeq) events.push(ev);
  }
  return events;
}

interface SampledEvent {
  lineStart: number;
  lineEnd: number;
  seq: number;
}

function sampleEventAtFd(
  fd: number,
  fileSize: number,
  pos: number,
): SampledEvent | null {
  let offset = pos;
  let skippingPartial = pos > 0;
  let carry: Buffer = EMPTY_BUF;
  let carryStart = pos;

  while (offset < fileSize) {
    const chunk = readAtSync(
      fd,
      offset,
      Math.min(HEAD_SCAN_CHUNK_BYTES, fileSize - offset),
    );
    if (chunk.length === 0) break;
    const chunkOffset = offset;
    offset += chunk.length;

    if (skippingPartial) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl < 0) continue;
      skippingPartial = false;
      carry = chunk.subarray(firstNl + 1);
      carryStart = chunkOffset + firstNl + 1;
    } else {
      carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    }

    let lineStartInBuf = 0;
    while (lineStartInBuf < carry.length) {
      const nl = carry.indexOf(0x0a, lineStartInBuf);
      if (nl < 0) break;
      const ev = parseEventLine(carry, lineStartInBuf, nl);
      if (ev !== null && typeof ev.seq === "number" && Number.isFinite(ev.seq)) {
        return {
          lineStart: carryStart + lineStartInBuf,
          lineEnd: carryStart + nl + 1,
          seq: ev.seq,
        };
      }
      lineStartInBuf = nl + 1;
    }
    carry = carry.subarray(lineStartInBuf);
    carryStart += lineStartInBuf;
  }

  if (!skippingPartial && carry.length > 0) {
    const ev = parseEventLine(carry, 0, carry.length);
    if (ev !== null && typeof ev.seq === "number" && Number.isFinite(ev.seq)) {
      return { lineStart: carryStart, lineEnd: fileSize, seq: ev.seq };
    }
  }
  return null;
}

function tailSeqBounds(buf: Buffer, hasPrefix: boolean): {
  firstSeq: number | null;
  lastSeq: number | null;
  firstCompleteOffset: number;
} {
  let firstCompleteOffset = 0;
  if (hasPrefix) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl < 0) {
      return { firstSeq: null, lastSeq: null, firstCompleteOffset: buf.length };
    }
    firstCompleteOffset = firstNl + 1;
  }

  let firstSeq: number | null = null;
  let pos = firstCompleteOffset;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const end = nl >= 0 ? nl : buf.length;
    const ev = parseEventLine(buf, pos, end);
    if (ev !== null && typeof ev.seq === "number" && Number.isFinite(ev.seq)) {
      firstSeq = ev.seq;
      break;
    }
    if (nl < 0) break;
    pos = nl + 1;
  }

  let lastSeq: number | null = null;
  let end = buf.length;
  while (end > firstCompleteOffset) {
    const nl = buf.lastIndexOf(0x0a, end - 1);
    const start = nl >= firstCompleteOffset ? nl + 1 : firstCompleteOffset;
    const ev = parseEventLine(buf, start, end);
    if (ev !== null && typeof ev.seq === "number" && Number.isFinite(ev.seq)) {
      lastSeq = ev.seq;
      break;
    }
    end = nl >= firstCompleteOffset ? nl : firstCompleteOffset;
  }

  return { firstSeq, lastSeq, firstCompleteOffset };
}

function findUpperOffsetForBeforeSeq(
  fd: number,
  tailStart: number,
  beforeSeq: number,
): number {
  let lo = 0;
  let hi = tailStart;
  while (hi - lo > READ_PAGE_CHUNK_BYTES) {
    const mid = Math.floor((lo + hi) / 2);
    const sample = sampleEventAtFd(fd, hi, mid);
    if (sample === null || sample.lineStart >= hi || sample.lineEnd <= lo) {
      break;
    }
    if (sample.seq < beforeSeq) {
      lo = sample.lineEnd;
    } else {
      hi = sample.lineStart;
    }
  }
  return hi;
}

function findLowerOffsetForAfterSeq(
  fd: number,
  tailStart: number,
  afterSeq: number,
): number {
  let lo = 0;
  let hi = tailStart;
  while (hi - lo > READ_PAGE_CHUNK_BYTES) {
    const mid = Math.floor((lo + hi) / 2);
    const sample = sampleEventAtFd(fd, hi, mid);
    if (sample === null || sample.lineStart >= hi || sample.lineEnd <= lo) {
      break;
    }
    if (sample.seq <= afterSeq) {
      lo = sample.lineEnd;
    } else {
      hi = sample.lineStart;
    }
  }
  return lo;
}

function lastFiniteSeq(events: readonly ChannelEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const seq = events[i].seq;
    if (typeof seq === "number" && Number.isFinite(seq)) return seq;
  }
  return 0;
}

/**
 * Read only the first event, bounded tail events, last committed seq, and
 * byte size from `events.jsonl` without loading the entire log.
 */
export async function readChannelHeadAndTailEvents(
  name: string,
  project?: string,
  opts?: { tailLimit?: number },
): Promise<{
  first: ChannelEvent | null;
  tail: ChannelEvent[];
  lastSeq: number;
  fileBytes: number;
}> {
  const tailLimit = opts?.tailLimit ?? DEFAULT_HEAD_TAIL_LIMIT;
  if (!Number.isInteger(tailLimit) || tailLimit < 0) {
    throw new Error(
      "readChannelHeadAndTailEvents: tailLimit must be a non-negative integer",
    );
  }

  const file = eventsPath(name, project);
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { first: null, tail: [], lastSeq: 0, fileBytes: 0 };
    }
    throw err;
  }

  try {
    const fileBytes = fs.fstatSync(fd).size;
    if (fileBytes === 0) {
      return { first: null, tail: [], lastSeq: 0, fileBytes: 0 };
    }

    if (fileBytes <= READ_PAGE_CHUNK_BYTES) {
      const buf = readAtSync(fd, 0, fileBytes);
      let first: ChannelEvent | null = null;
      let pos = 0;
      while (pos < buf.length) {
        const nl = buf.indexOf(0x0a, pos);
        const end = nl >= 0 ? nl : buf.length;
        const ev = parseEventLine(buf, pos, end);
        if (ev !== null) {
          first = ev;
          break;
        }
        if (nl < 0) break;
        pos = nl + 1;
      }

      const collected: ChannelEvent[] = [];
      collectEventsBackwardFromBuffer(buf, collected, Math.max(tailLimit, 1));
      collected.reverse();
      const lastSeq =
        lastFiniteSeq(collected) || readLastJsonlSeqFd(fd, fileBytes, file);
      return {
        first,
        tail: tailLimit === 0 ? [] : collected,
        lastSeq,
        fileBytes,
      };
    }

    const first = readFirstValidEventFd(fd, fileBytes);
    const collected = readLastEventsBackwardFd(
      fd,
      fileBytes,
      Math.max(tailLimit, 1),
    );
    const lastSeq =
      lastFiniteSeq(collected) || readLastJsonlSeqFd(fd, fileBytes, file);
    return {
      first,
      tail: tailLimit === 0 ? [] : collected,
      lastSeq,
      fileBytes,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export async function readChannelEvents(
  name: string,
  project?: string,
  pagination?: ReadChannelEventsPagination,
): Promise<ChannelEvent[]> {
  const hasPagination =
    pagination !== undefined &&
    (pagination.afterSeq !== undefined ||
      pagination.beforeSeq !== undefined ||
      pagination.limit !== undefined);

  const afterSeq = pagination?.afterSeq;
  const beforeSeq = pagination?.beforeSeq;
  const limit = pagination?.limit;

  if (hasPagination) {
    if (afterSeq !== undefined && beforeSeq !== undefined) {
      throw new Error(
        "readChannelEvents: pass only one of afterSeq / beforeSeq",
      );
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
      throw new Error(
        "readChannelEvents: limit must be a non-negative integer",
      );
    }
    if (limit === 0) return [];
  }

  const file = eventsPath(name, project);
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }

  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize === 0) return [];

    if (!hasPagination) {
      return readAllEventsFd(fd, fileSize);
    }

    // limit only: backward chunked read from EOF, returned ascending.
    if (afterSeq === undefined && beforeSeq === undefined) {
      return limit !== undefined
        ? readLastEventsBackwardFd(fd, fileSize, limit)
        : readAllEventsFd(fd, fileSize);
    }

    const cap = limit ?? DEFAULT_CURSOR_PAGE_SIZE;

    if (fileSize <= READ_PAGE_CHUNK_BYTES) {
      const all = readAllEventsFd(fd, fileSize);
      if (afterSeq !== undefined) {
        return all.filter((ev) => ev.seq > afterSeq).slice(0, cap);
      }
      const target = beforeSeq as number;
      const filtered = all.filter((ev) => ev.seq < target);
      return filtered.slice(Math.max(0, filtered.length - cap));
    }

    // Probe the last chunk first: handles tail polling / recent cursors in 1 pread.
    const tailLen = Math.min(fileSize, READ_PAGE_CHUNK_BYTES);
    const tailStart = fileSize - tailLen;
    const tailBuf = readAtSync(fd, tailStart, tailLen);
    const bounds = tailSeqBounds(tailBuf, tailStart > 0);

    if (afterSeq !== undefined) {
      if (bounds.lastSeq !== null && bounds.lastSeq <= afterSeq) return [];
      if (bounds.firstSeq !== null && bounds.firstSeq <= afterSeq) {
        const events: ChannelEvent[] = [];
        let pos = bounds.firstCompleteOffset;
        while (pos < tailBuf.length && events.length < cap) {
          const nl = tailBuf.indexOf(0x0a, pos);
          const end = nl >= 0 ? nl : tailBuf.length;
          const ev = parseEventLine(tailBuf, pos, end);
          if (ev !== null && ev.seq > afterSeq) events.push(ev);
          if (nl < 0) break;
          pos = nl + 1;
        }
        return events;
      }
      const searchEnd =
        bounds.firstSeq === null
          ? fileSize
          : tailStart + bounds.firstCompleteOffset;
      const startOffset = findLowerOffsetForAfterSeq(fd, searchEnd, afterSeq);
      return readEventsForwardFromOffsetFd(fd, fileSize, startOffset, afterSeq, cap);
    }

    const target = beforeSeq as number;
    if (bounds.firstSeq !== null && bounds.firstSeq < target) {
      const collected: ChannelEvent[] = [];
      collectEventsBackwardFromBuffer(
        tailBuf.subarray(bounds.firstCompleteOffset),
        collected,
        cap,
        target,
      );
      if (collected.length === cap) {
        collected.reverse();
        return collected;
      }
      return readLastEventsBackwardFd(fd, fileSize, cap, target);
    }

    const searchEnd =
      bounds.firstSeq === null
        ? fileSize
        : tailStart + bounds.firstCompleteOffset;
    const endOffset = findUpperOffsetForBeforeSeq(fd, searchEnd, target);
    return readLastEventsBackwardFd(fd, endOffset, cap, target);
  } finally {
    fs.closeSync(fd);
  }
}
