import { EventEmitter } from "node:events";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createChannel,
  sendMessage,
  watchChannelEvents,
} from "../../src/channel/index.js";
import { eventsPath } from "../../src/channel/internal/store/paths.js";
import { setupChannelTmp, type TmpEnv } from "./setup.js";

async function nextWithTimeout<T>(
  gen: AsyncGenerator<T>,
  timeoutMs = 2000,
): Promise<IteratorResult<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      gen.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`watch timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

describe("watchChannelEvents", () => {
  let env: TmpEnv;

  beforeEach(() => {
    env = setupChannelTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("preserves UTF-8 characters split across incremental reads", async () => {
    const channel = "utf8-boundary";
    await createChannel({ channel, by: "main" });

    const messageLine = Buffer.from(
      `${JSON.stringify({
        seq: 2,
        ts: "2026-08-18T00:00:00.000Z",
        kind: "message",
        by: "worker",
        text: "中",
      })}\n`,
      "utf8",
    );
    const characterStart = messageLine.indexOf(Buffer.from("中", "utf8"));
    expect(characterStart).toBeGreaterThanOrEqual(0);

    const file = eventsPath(channel);
    fs.appendFileSync(file, messageLine.subarray(0, characterStart + 1));

    const abortController = new AbortController();
    const events = watchChannelEvents({
      channel,
      fromStart: true,
      signal: abortController.signal,
    });

    try {
      const first = await events.next();
      expect(first.value).toMatchObject({ kind: "create" });

      const secondEvent = events.next();
      fs.appendFileSync(file, messageLine.subarray(characterStart + 1));

      await expect(secondEvent).resolves.toMatchObject({
        done: false,
        value: { kind: "message", text: "中" },
      });
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });

  it("delivers appended events in < 10ms without starting a polling interval", async () => {
    const channel = "low-latency";
    await createChannel({ channel, by: "main" });

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const abortController = new AbortController();
    const events = watchChannelEvents({
      channel,
      signal: abortController.signal,
    });

    try {
      // Prime generator so persistent FileHandle and fs.watch listeners are active.
      const firstPending = nextWithTimeout(events);
      await new Promise((r) => setTimeout(r, 20));
      expect(setIntervalSpy).not.toHaveBeenCalled();

      const samples: number[] = [];
      for (let i = 0; i < 20; i++) {
        await sendMessage({ channel, by: "main", text: `fast-${i}` });
        const t0 = performance.now();
        const result = i === 0 ? await firstPending : await nextWithTimeout(events);
        samples.push(performance.now() - t0);
        expect(result.done).toBe(false);
        expect(result.value).toMatchObject({ kind: "message", text: `fast-${i}` });
      }

      samples.sort((a, b) => a - b);
      const p50 = samples[Math.floor(0.5 * samples.length)];
      const p95 = samples[Math.floor(0.95 * (samples.length - 1))];
      expect(p50).toBeLessThan(10);
      expect(p95).toBeLessThan(25);
      expect(setIntervalSpy).not.toHaveBeenCalled();
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });

  it("recovers across force recreate (inode replacement)", async () => {
    const channel = "recreate";
    await createChannel({ channel, by: "main" });

    const abortController = new AbortController();
    const events = watchChannelEvents({
      channel,
      signal: abortController.signal,
    });

    try {
      const pendingBefore = nextWithTimeout(events);
      await new Promise((r) => setTimeout(r, 20));

      await sendMessage({ channel, by: "main", text: "before-force" });
      expect((await pendingBefore).value).toMatchObject({ text: "before-force" });

      const pendingAfter = nextWithTimeout(events, 3000);
      await createChannel({ channel, by: "main", force: true });
      await sendMessage({ channel, by: "main", text: "after-force" });

      const seen: string[] = [];
      const firstAfter = await pendingAfter;
      if (firstAfter.value?.kind === "create") {
        const secondAfter = await nextWithTimeout(events, 3000);
        if (typeof secondAfter.value?.text === "string") seen.push(secondAfter.value.text);
      } else if (typeof firstAfter.value?.text === "string") {
        seen.push(firstAfter.value.text);
      }
      expect(seen).toContain("after-force");
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });

  it("recovers across in-place truncation", async () => {
    const channel = "truncate";
    await createChannel({ channel, by: "main" });
    await sendMessage({ channel, by: "main", text: "padding-1-".repeat(20) });

    const file = eventsPath(channel);
    const abortController = new AbortController();
    const events = watchChannelEvents({
      channel,
      signal: abortController.signal,
    });

    try {
      const pending = nextWithTimeout(events);
      await new Promise((r) => setTimeout(r, 20));

      fs.truncateSync(file, 0);
      const rewritten = {
        seq: 1,
        ts: "2027-01-02T00:00:00.000Z",
        kind: "message",
        by: "main",
        text: "post-truncate",
      };
      fs.appendFileSync(file, `${JSON.stringify(rewritten)}\n`);

      await expect(pending).resolves.toMatchObject({
        done: false,
        value: { kind: "message", text: "post-truncate" },
      });
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });

  it("falls back to polling only when fs.watch throws or emits error", async () => {
    const channel = "watch-fallback";
    await createChannel({ channel, by: "main" });

    const fakeWatchers: (EventEmitter & { close: () => void })[] = [];
    vi.spyOn(fs, "watch").mockImplementation(() => {
      const emitter = Object.assign(new EventEmitter(), {
        close: vi.fn(),
      });
      fakeWatchers.push(emitter);
      return emitter as unknown as fs.FSWatcher;
    });
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");

    const abortController = new AbortController();
    const events = watchChannelEvents({
      channel,
      signal: abortController.signal,
    });

    try {
      const pending = nextWithTimeout(events, 3000);
      await new Promise((r) => setTimeout(r, 20));
      expect(setIntervalSpy).not.toHaveBeenCalled();

      // Emit an error on the file watcher to trigger fallback polling.
      fakeWatchers.at(-1)?.emit("error", new Error("EMFILE"));
      await sendMessage({ channel, by: "main", text: "via-poll" });

      expect(setIntervalSpy).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toMatchObject({
        done: false,
        value: { kind: "message", text: "via-poll" },
      });
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });

  it("returns immediately when AbortSignal is already aborted", async () => {
    const channel = "pre-aborted";
    await createChannel({ channel, by: "main" });
    const abortController = new AbortController();
    abortController.abort();
    const watchSpy = vi.spyOn(fs, "watch");

    const events = watchChannelEvents({
      channel,
      signal: abortController.signal,
    });
    await expect(events.next()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(watchSpy).not.toHaveBeenCalled();
  });
});
