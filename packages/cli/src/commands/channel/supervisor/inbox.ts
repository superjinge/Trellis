/**
 * Inbox watcher: tails events.jsonl for worker-addressed messages and
 * interrupt requests, then forwards accepted input into the worker's stdin.
 * A persisted cursor file keeps respawns from replaying events the previous
 * supervisor already delivered.
 *
 * Step 3 of the supervisor refactor: pulled out of supervisor.ts so the
 * orchestrator only needs to call `runInboxWatcher(...)`. Cursor
 * read/write helpers stay private to this module.
 */

import type { ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";

import {
  DEFAULT_INBOX_POLICY,
  matchesInboxPolicy,
  type InboxPolicy,
} from "@mindfoldhq/trellis-core/channel";

import type { WorkerAdapter } from "../adapters/index.js";
import { appendEvent } from "../store/events.js";
import { workerFile } from "../store/paths.js";
import { watchEvents } from "../store/watch.js";
import type { ShutdownController } from "./shutdown.js";
import type { TurnTracker } from "./turns.js";

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

const DEFAULT_READINESS_TIMEOUT_MS = 60_000;

export interface InboxWatcherArgs {
  channelName: string;
  workerName: string;
  adapter: WorkerAdapter;
  ctx: unknown;
  child: Child;
  signal: AbortSignal;
  /** Inbox delivery policy. Defaults to `explicitOnly` (legacy behavior). */
  inboxPolicy?: InboxPolicy;
  turnTracker?: TurnTracker;
  /** Maximum time to wait for `adapter.isReady(ctx)` before recording an error. */
  readinessTimeoutMs?: number;
  /** Explicit channel project bucket. */
  project?: string;
  /** Optional shutdown hook to reset per-turn completion when a turn starts. */
  shutdown?: Pick<ShutdownController, "markTurnStarted">;
}

export async function runInboxWatcher(args: InboxWatcherArgs): Promise<void> {
  const { channelName, workerName, adapter, ctx, child, signal, project } =
    args;
  const inboxPolicy = args.inboxPolicy ?? DEFAULT_INBOX_POLICY;
  const readinessTimeoutMs =
    args.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  // Resume from persisted cursor: first-time spawn → 0 (read full backlog);
  // respawn after kill → last forwarded seq (no replay).
  let cursor = readInboxCursor(channelName, workerName, project);

  for await (const ev of watchEvents(
    channelName,
    {
      self: workerName, // ignore our own events
      kind: ["message", "interrupt_requested"],
    },
    // First run with cursor=0 reads backlog from start; subsequent runs
    // use sinceSeq to skip already-processed events. Both cases tail
    // future events normally.
    {
      signal,
      sinceSeq: cursor,
      fromStart: cursor === 0 ? true : undefined,
      project,
    },
  )) {
    if (signal.aborted) return;
    if (ev.kind === "message") {
      // Core decides delivery from the worker's inbox policy: explicitOnly
      // (default) consumes only targeted messages; broadcastAndExplicit
      // also consumes broadcasts.
      if (!matchesInboxPolicy(ev, workerName, inboxPolicy)) continue;
    } else if ((ev as { worker?: string }).worker !== workerName) {
      continue;
    }

    const text = ((ev as { text?: string }).text ?? "").trim();
    const interruptText = ((ev as { message?: string }).message ?? "").trim();
    const isInterrupt = ev.kind === "interrupt_requested";
    if (!text && (!isInterrupt || !interruptText)) continue;

    // Block until the adapter says it can accept input (e.g. codex
    // thread/start has produced a threadId). Record a durable error if we
    // time out before being aborted so undelivered messages are visible.
    if (!adapter.isReady(ctx)) {
      const deadline = Date.now() + readinessTimeoutMs;
      while (
        !adapter.isReady(ctx) &&
        Date.now() < deadline &&
        !signal.aborted
      ) {
        await sleep(25);
      }
      if (signal.aborted) return;
      if (!adapter.isReady(ctx)) {
        await appendEvent(
          channelName,
          {
            kind: "error",
            by: workerName,
            worker: workerName,
            message: `worker not ready within ${readinessTimeoutMs}ms; message seq=${ev.seq} could not be delivered`,
            detail: { reason: "readiness-timeout", messageSeq: ev.seq },
          },
          project,
        ).catch(() => undefined);
        // Advance the cursor so we don't re-attempt this exact event on next start.
        cursor = ev.seq;
        writeInboxCursor(channelName, workerName, cursor, project);
        continue;
      }
    }

    if (!isInterrupt) {
      await waitForActiveTurnToFinish(args.turnTracker, signal);
      if (signal.aborted) return;
    }

    if (isInterrupt) {
      const aborted = args.turnTracker?.abortCurrent();
      if (aborted) {
        await appendEvent(
          channelName,
          {
            kind: "turn_finished",
            by: workerName,
            worker: workerName,
            inputSeq: aborted.inputSeq,
            turnId: aborted.turnId,
            outcome: "aborted",
          },
          project,
        );
      }
      await appendEvent(
        channelName,
        {
          kind: "interrupted",
          by: workerName,
          worker: workerName,
          ...(aborted?.turnId ? { turnId: aborted.turnId } : {}),
          reason: "user",
          method: "stdin",
          outcome: aborted ? "interrupted" : "no-active-turn",
        },
        project,
      );
    }
    let turn = args.turnTracker?.begin(ev.seq);
    if (turn) {
      args.shutdown?.markTurnStarted?.();
    }
    try {
      if (turn) {
        await appendEvent(
          channelName,
          {
            kind: "turn_started",
            by: workerName,
            worker: workerName,
            inputSeq: ev.seq,
            turnId: turn.turnId,
          },
          project,
        );
      }
      child.stdin.write(
        isInterrupt
          ? adapter.encodeInterruptMessage(interruptText, ctx)
          : adapter.encodeUserMessage(text, ctx),
      );
      cursor = ev.seq;
      writeInboxCursor(channelName, workerName, cursor, project);
    } catch {
      if (turn) {
        args.turnTracker?.finish({
          turnId: turn.turnId,
          generation: turn.generation,
        });
        await appendEvent(
          channelName,
          {
            kind: "turn_finished",
            by: workerName,
            worker: workerName,
            inputSeq: turn.inputSeq,
            turnId: turn.turnId,
            outcome: "aborted",
          },
          project,
        ).catch(() => undefined);
        turn = undefined;
      }
      // stdin closed, worker exiting — bail out
      return;
    }
  }
}

/**
 * Per-worker inbox consumption cursor. Persisted to
 * `<worker>.inbox-cursor` so a respawn (same worker name) doesn't replay
 * messages that the previous supervisor already forwarded into the worker
 * process. The cursor is the highest seq we've already turned into a
 * worker stdin write.
 */
function readInboxCursor(
  channelName: string,
  workerName: string,
  project?: string,
): number {
  try {
    const raw = fs.readFileSync(
      workerFile(channelName, workerName, "inbox-cursor", project),
      "utf-8",
    );
    const n = Number(raw.trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function writeInboxCursor(
  channelName: string,
  workerName: string,
  seq: number,
  project?: string,
): void {
  try {
    fs.writeFileSync(
      workerFile(channelName, workerName, "inbox-cursor", project),
      String(seq),
      "utf-8",
    );
  } catch {
    // ignore — cursor is best-effort; worst case we replay a message
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForActiveTurnToFinish(
  turnTracker: TurnTracker | undefined,
  signal: AbortSignal,
): Promise<void> {
  while (turnTracker?.current() && !signal.aborted) {
    await sleep(25);
  }
}
