import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

import type { ChannelEvent } from "./events.js";
import { matchesEventFilter, type ChannelEventFilter } from "./filter.js";
import { channelDir, eventsPath } from "./paths.js";

export type WatchFilter = ChannelEventFilter;

const EVENTS_FILENAME = "events.jsonl";
const FALLBACK_POLL_MS = 200;

interface WatchState {
  fh: fs.promises.FileHandle | null;
  ino: number | null;
  dev: number | null;
  dirIno: number | null;
  dirDev: number | null;
  byteOffset: number;
  carry: string;
  decoder: StringDecoder;
  fileWatcher: fs.FSWatcher | null;
  dirWatcher: fs.FSWatcher | null;
  parentWatcher: fs.FSWatcher | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  needsReconcile: boolean;
  closed: boolean;
}

function resetProgress(state: WatchState, byteOffset = 0): void {
  state.byteOffset = byteOffset;
  state.carry = "";
  state.decoder = new StringDecoder("utf8");
}

function closeWatcher(watcher: fs.FSWatcher | null): null {
  if (watcher) {
    try {
      watcher.close();
    } catch {
      // already closed
    }
  }
  return null;
}

async function closeHandle(state: WatchState): Promise<void> {
  const fh = state.fh;
  state.fh = null;
  state.ino = null;
  state.dev = null;
  if (fh) {
    try {
      await fh.close();
    } catch {
      // already closed
    }
  }
}

function isEnoent(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

function ensureFallbackPoll(state: WatchState, wake: () => void): void {
  if (state.closed || state.pollTimer !== null) return;
  state.pollTimer = setInterval(wake, FALLBACK_POLL_MS);
}

function attachFileWatcher(
  filePath: string,
  state: WatchState,
  wake: () => void,
): void {
  state.fileWatcher = closeWatcher(state.fileWatcher);
  if (state.closed) return;
  try {
    const watcher = fs.watch(filePath, (eventType) => {
      if (eventType === "rename") state.needsReconcile = true;
      wake();
    });
    watcher.on("error", (err) => {
      if (state.fileWatcher === watcher) {
        state.fileWatcher = closeWatcher(state.fileWatcher);
      }
      if (isEnoent(err)) {
        state.needsReconcile = true;
      } else {
        ensureFallbackPoll(state, wake);
      }
      wake();
    });
    state.fileWatcher = watcher;
  } catch (err) {
    if (isEnoent(err)) {
      state.needsReconcile = true;
    } else {
      ensureFallbackPoll(state, wake);
    }
  }
}

function attachDirWatcher(
  dir: string,
  state: WatchState,
  wake: () => void,
): void {
  state.dirWatcher = closeWatcher(state.dirWatcher);
  if (state.closed) return;
  try {
    const watcher = fs.watch(dir, (eventType, filename) => {
      if (filename && filename !== EVENTS_FILENAME) return;
      if (state.fileWatcher !== null && eventType === "change") return;
      if (eventType === "rename") state.needsReconcile = true;
      wake();
    });
    watcher.on("error", (err) => {
      if (state.dirWatcher === watcher) {
        state.dirWatcher = closeWatcher(state.dirWatcher);
      }
      if (isEnoent(err)) {
        state.needsReconcile = true;
      } else {
        ensureFallbackPoll(state, wake);
      }
      wake();
    });
    state.dirWatcher = watcher;
  } catch (err) {
    if (isEnoent(err)) {
      state.needsReconcile = true;
    } else {
      ensureFallbackPoll(state, wake);
    }
  }
}

function attachParentWatcher(
  dir: string,
  channelName: string,
  state: WatchState,
  wake: () => void,
): void {
  if (state.parentWatcher !== null || state.closed) return;
  const parent = path.dirname(dir);
  try {
    const watcher = fs.watch(parent, (_eventType, filename) => {
      if (filename && filename !== channelName) return;
      state.needsReconcile = true;
      wake();
    });
    watcher.on("error", () => {
      if (state.parentWatcher === watcher) {
        state.parentWatcher = closeWatcher(state.parentWatcher);
      }
      ensureFallbackPoll(state, wake);
      wake();
    });
    state.parentWatcher = watcher;
  } catch {
    ensureFallbackPoll(state, wake);
  }
}

async function openFile(
  filePath: string,
  state: WatchState,
  wake: () => void,
  startAtEnd: boolean,
): Promise<fs.Stats | null> {
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(filePath, "r");
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }

  try {
    // Attach the inode watcher before stat() so writes between attach and
    // stat are included in initial size, and writes after stat trigger a wake.
    state.fh = fh;
    attachFileWatcher(filePath, state, wake);
    const stat = await fh.stat();
    state.ino = stat.ino;
    state.dev = stat.dev;
    resetProgress(state, startAtEnd ? stat.size : 0);
    return stat;
  } catch (err) {
    state.fileWatcher = closeWatcher(state.fileWatcher);
    await closeHandle(state);
    if (isEnoent(err)) return null;
    throw err;
  }
}

async function reconcileWatchTarget(
  dir: string,
  channelName: string,
  filePath: string,
  state: WatchState,
  wake: () => void,
): Promise<fs.Stats | null> {
  let dirStat: fs.Stats | null = null;
  try {
    dirStat = await fs.promises.stat(dir);
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }

  if (dirStat === null) {
    state.fileWatcher = closeWatcher(state.fileWatcher);
    state.dirWatcher = closeWatcher(state.dirWatcher);
    state.dirIno = null;
    state.dirDev = null;
    await closeHandle(state);
    resetProgress(state, 0);
    attachParentWatcher(dir, channelName, state, wake);
    state.needsReconcile = true;
    return null;
  }

  if (state.parentWatcher !== null) {
    state.parentWatcher = closeWatcher(state.parentWatcher);
  }
  if (
    state.dirWatcher === null ||
    state.dirIno !== dirStat.ino ||
    state.dirDev !== dirStat.dev
  ) {
    state.dirIno = dirStat.ino;
    state.dirDev = dirStat.dev;
    attachDirWatcher(dir, state, wake);
  }

  let pathStat: fs.Stats;
  try {
    pathStat = await fs.promises.stat(filePath);
  } catch (err) {
    if (!isEnoent(err)) throw err;
    state.fileWatcher = closeWatcher(state.fileWatcher);
    await closeHandle(state);
    resetProgress(state, 0);
    state.needsReconcile = false;
    return null;
  }

  if (
    state.fh === null ||
    state.ino !== pathStat.ino ||
    state.dev !== pathStat.dev
  ) {
    state.fileWatcher = closeWatcher(state.fileWatcher);
    await closeHandle(state);
    const openedStat = await openFile(filePath, state, wake, false);
    state.needsReconcile = openedStat === null;
    return openedStat;
  }

  if (state.fileWatcher === null && state.pollTimer === null) {
    attachFileWatcher(filePath, state, wake);
  }
  state.needsReconcile = false;
  return state.fh.stat();
}

async function readNewEvents(
  dir: string,
  channelName: string,
  filePath: string,
  state: WatchState,
  wake: () => void,
): Promise<ChannelEvent[]> {
  let stat: fs.Stats | null;
  if (state.needsReconcile || state.fh === null) {
    stat = await reconcileWatchTarget(dir, channelName, filePath, state, wake);
    if (stat === null) return [];
  } else {
    try {
      stat = await state.fh.stat();
    } catch (err) {
      if (!isEnoent(err)) throw err;
      state.needsReconcile = true;
      stat = await reconcileWatchTarget(dir, channelName, filePath, state, wake);
      if (stat === null) return [];
    }
  }

  const fh = state.fh;
  if (fh === null) return [];

  if (stat.size < state.byteOffset) {
    resetProgress(state, 0);
  }
  if (stat.size <= state.byteOffset) return [];

  const length = stat.size - state.byteOffset;
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await fh.read(
      buf,
      totalRead,
      length - totalRead,
      state.byteOffset + totalRead,
    );
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  if (totalRead === 0) return [];

  state.byteOffset += totalRead;
  const slice = totalRead === length ? buf : buf.subarray(0, totalRead);
  const text = state.carry + state.decoder.write(slice);
  const lines = text.split("\n");
  state.carry = lines.pop() ?? "";
  const events: ChannelEvent[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    try {
      events.push(JSON.parse(t) as ChannelEvent);
    } catch {
      continue;
    }
  }
  return events;
}

export async function* watchEvents(
  channelName: string,
  filter: WatchFilter,
  opts: {
    signal?: AbortSignal;
    fromStart?: boolean;
    sinceSeq?: number;
    project?: string;
  } = {},
): AsyncGenerator<ChannelEvent, void, unknown> {
  if (opts.signal?.aborted) return;

  const dir = channelDir(channelName, opts.project);
  const file = eventsPath(channelName, opts.project);
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }

  const state: WatchState = {
    fh: null,
    ino: null,
    dev: null,
    dirIno: null,
    dirDev: null,
    byteOffset: 0,
    carry: "",
    decoder: new StringDecoder("utf8"),
    fileWatcher: null,
    dirWatcher: null,
    parentWatcher: null,
    pollTimer: null,
    needsReconcile: false,
    closed: false,
  };
  const sinceSeq = opts.sinceSeq;

  let resolveNext: (() => void) | null = null;
  let pendingWake = false;

  const wake = (): void => {
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r();
    } else {
      pendingWake = true;
    }
  };

  try {
    const dirStat = await fs.promises.stat(dir);
    state.dirIno = dirStat.ino;
    state.dirDev = dirStat.dev;
  } catch (err) {
    if (!isEnoent(err)) throw err;
  }
  attachDirWatcher(dir, state, wake);

  const startAtEnd = !opts.fromStart && opts.sinceSeq === undefined;
  const initialStat = await openFile(file, state, wake, startAtEnd);
  if (initialStat === null) {
    state.needsReconcile = true;
  }

  const abortHandler = (): void => wake();
  opts.signal?.addEventListener("abort", abortHandler);

  try {
    while (true) {
      if (opts.signal?.aborted) return;

      const fresh = await readNewEvents(dir, channelName, file, state, wake);
      for (const ev of fresh) {
        if (sinceSeq !== undefined && ev.seq <= sinceSeq) continue;
        if (matchesEventFilter(ev, filter)) yield ev;
        if (opts.signal?.aborted) return;
      }

      if (opts.signal?.aborted) return;
      if (pendingWake) {
        pendingWake = false;
        continue;
      }

      await new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
    }
  } finally {
    state.closed = true;
    if (state.pollTimer !== null) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.fileWatcher = closeWatcher(state.fileWatcher);
    state.dirWatcher = closeWatcher(state.dirWatcher);
    state.parentWatcher = closeWatcher(state.parentWatcher);
    await closeHandle(state);
    opts.signal?.removeEventListener("abort", abortHandler);
  }
}
