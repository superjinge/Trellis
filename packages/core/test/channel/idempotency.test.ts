import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createChannel,
  postThread,
  readChannelEvents,
  sendMessage,
} from "../../src/channel/index.js";
import {
  appendEvent,
  appendEventFast,
} from "../../src/channel/internal/store/events.js";
import { eventsPath, projectKey } from "../../src/channel/internal/store/paths.js";
import { setupChannelTmp, type TmpEnv } from "./setup.js";

describe("durable idempotency", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupChannelTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  describe("sendMessage", () => {
    it("returns the original event when replayed with the same key", async () => {
      await createChannel({ channel: "c", by: "main" });
      const first = await sendMessage({
        channel: "c",
        by: "main",
        text: "hello",
        idempotencyKey: "cmd-1",
      });
      const second = await sendMessage({
        channel: "c",
        by: "main",
        text: "hello",
        idempotencyKey: "cmd-1",
      });

      expect(second.seq).toBe(first.seq);
      expect(second.ts).toBe(first.ts);
      expect(second.idempotencyKey).toBe("cmd-1");

      const events = await readChannelEvents({ channel: "c" });
      const messages = events.filter((e) => e.kind === "message");
      expect(messages).toHaveLength(1);
    });

    it("appends independent events when no key is provided", async () => {
      await createChannel({ channel: "c", by: "main" });
      const a = await sendMessage({ channel: "c", by: "main", text: "hi" });
      const b = await sendMessage({ channel: "c", by: "main", text: "hi" });
      expect(b.seq).toBe(a.seq + 1);

      const events = await readChannelEvents({ channel: "c" });
      const messages = events.filter((e) => e.kind === "message");
      expect(messages).toHaveLength(2);
    });

    it("treats different keys as distinct writes", async () => {
      await createChannel({ channel: "c", by: "main" });
      const a = await sendMessage({
        channel: "c",
        by: "main",
        text: "one",
        idempotencyKey: "k-1",
      });
      const b = await sendMessage({
        channel: "c",
        by: "main",
        text: "two",
        idempotencyKey: "k-2",
      });
      expect(b.seq).toBe(a.seq + 1);
    });

    it("survives a simulated process restart by reading the durable log", async () => {
      await createChannel({ channel: "c", by: "main" });
      const first = await sendMessage({
        channel: "c",
        by: "main",
        text: "hello",
        idempotencyKey: "cmd-restart",
      });

      // Simulating restart: re-invoke without any in-memory state.
      // The implementation must read the existing JSONL to detect the key.
      const replayed = await sendMessage({
        channel: "c",
        by: "main",
        text: "hello",
        idempotencyKey: "cmd-restart",
      });
      expect(replayed.seq).toBe(first.seq);

      const events = await readChannelEvents({ channel: "c" });
      expect(events.filter((e) => e.kind === "message")).toHaveLength(1);
    });
  });

  describe("postThread", () => {
    it("returns the original event when replayed with the same key", async () => {
      await createChannel({ channel: "f", by: "main", type: "forum" });
      const first = await postThread({
        channel: "f",
        by: "main",
        action: "opened",
        thread: "t1",
        title: "Title",
        idempotencyKey: "thread-1",
      });
      const second = await postThread({
        channel: "f",
        by: "main",
        action: "opened",
        thread: "t1",
        title: "Title",
        idempotencyKey: "thread-1",
      });

      expect(second.seq).toBe(first.seq);
      expect(second.ts).toBe(first.ts);

      const events = await readChannelEvents({ channel: "f" });
      const threads = events.filter((e) => e.kind === "thread");
      expect(threads).toHaveLength(1);
    });

    it("appends independent thread events when no key is provided", async () => {
      await createChannel({ channel: "f", by: "main", type: "forum" });
      await postThread({
        channel: "f",
        by: "main",
        action: "opened",
        thread: "t1",
      });
      await postThread({
        channel: "f",
        by: "main",
        action: "comment",
        thread: "t1",
        text: "one",
      });
      await postThread({
        channel: "f",
        by: "main",
        action: "comment",
        thread: "t1",
        text: "two",
      });
      const events = await readChannelEvents({ channel: "f" });
      const comments = events.filter(
        (e) => e.kind === "thread" && e.action === "comment",
      );
      expect(comments).toHaveLength(2);
    });
  });

  describe("validation", () => {
    it("rejects empty idempotency keys", async () => {
      await createChannel({ channel: "c", by: "main" });
      await expect(
        sendMessage({
          channel: "c",
          by: "main",
          text: "hi",
          idempotencyKey: "",
        }),
      ).rejects.toThrow(/idempotencyKey must be a non-empty string/);
    });

    it("rejects whitespace-only idempotency keys", async () => {
      await createChannel({ channel: "c", by: "main" });
      await expect(
        sendMessage({
          channel: "c",
          by: "main",
          text: "hi",
          idempotencyKey: "   ",
        }),
      ).rejects.toThrow(/idempotencyKey must be a non-empty string/);
    });

    it("rejects reusing a key across different event kinds", async () => {
      await createChannel({ channel: "f", by: "main", type: "forum" });
      await sendMessage({
        channel: "f",
        by: "main",
        text: "first",
        idempotencyKey: "shared",
      });
      await expect(
        postThread({
          channel: "f",
          by: "main",
          action: "opened",
          thread: "t1",
          idempotencyKey: "shared",
        }),
      ).rejects.toThrow(/already used for message/);
    });
  });

  describe("strict delivery replay", () => {
    it("does not duplicate undeliverable events when sendMessage is replayed", async () => {
      await createChannel({ channel: "c", by: "main" });
      const first = await sendMessage({
        channel: "c",
        by: "main",
        text: "hi",
        to: ["ghost-a", "ghost-b"],
        deliveryMode: "requireKnownWorker",
        idempotencyKey: "cmd-strict",
      });
      const replay = await sendMessage({
        channel: "c",
        by: "main",
        text: "hi",
        to: ["ghost-a", "ghost-b"],
        deliveryMode: "requireKnownWorker",
        idempotencyKey: "cmd-strict",
      });

      expect(replay.seq).toBe(first.seq);

      const events = await readChannelEvents({ channel: "c" });
      const undeliverable = events.filter((e) => e.kind === "undeliverable");
      expect(undeliverable).toHaveLength(2);
      expect(undeliverable.map((e) => e.targetWorker).sort()).toEqual([
        "ghost-a",
        "ghost-b",
      ]);
      expect(events.filter((e) => e.kind === "message")).toHaveLength(1);
    });

    it("uses the persisted message target when a strict send replay drifts", async () => {
      await createChannel({ channel: "c", by: "main" });
      await sendMessage({
        channel: "c",
        by: "main",
        text: "hi",
        to: "ghost-a",
        deliveryMode: "requireKnownWorker",
        idempotencyKey: "cmd-drift",
      });
      await sendMessage({
        channel: "c",
        by: "main",
        text: "hi",
        to: "ghost-b",
        deliveryMode: "requireKnownWorker",
        idempotencyKey: "cmd-drift",
      });

      const events = await readChannelEvents({ channel: "c" });
      const undeliverable = events.filter((e) => e.kind === "undeliverable");
      expect(undeliverable).toHaveLength(1);
      expect(undeliverable[0]).toMatchObject({
        targetWorker: "ghost-a",
        messageSeq: 2,
      });
    });
  });

  describe("appendEvent direct", () => {
    it("returns the same persisted event for repeated direct keyed appends", async () => {
      await createChannel({ channel: "c", by: "main" });
      const first = await appendEvent("c", {
        kind: "progress",
        by: "w",
        idempotencyKey: "p-1",
      });
      const second = await appendEvent("c", {
        kind: "progress",
        by: "w",
        idempotencyKey: "p-1",
      });
      expect(second.seq).toBe(first.seq);
    });

    it("delegates appendEventFast to idempotency-safe path when key is provided", async () => {
      await createChannel({ channel: "c", by: "main" });
      const first = await appendEventFast("c", {
        kind: "message",
        by: "w",
        text: "first",
        idempotencyKey: "fast-k1",
      });
      const replay = await appendEventFast("c", {
        kind: "message",
        by: "w",
        text: "first",
        idempotencyKey: "fast-k1",
      });
      expect(replay.seq).toBe(first.seq);
      await expect(
        appendEventFast("c", {
          kind: "progress",
          by: "w",
          idempotencyKey: "fast-k1",
        }),
      ).rejects.toThrow(/already used for message/);
    });

    it("matches escaped JSON keys (\\uXXXX, \\/, quotes, backslashes, non-ASCII) without false negatives", async () => {
      await createChannel({ channel: "esc", by: "main" });
      const file = eventsPath("esc", projectKey(env.projectDir));
      // Pad past 64KB chunk boundary so chunked byte pre-filter is exercised.
      const pad = "p".repeat(70 * 1024);
      fs.appendFileSync(
        file,
        `{"seq":2,"ts":"2027-01-02T00:00:00.000Z","kind":"message","by":"w","text":"${pad}"}\n`,
      );
      fs.appendFileSync(
        file,
        '{"seq":3,"ts":"2027-01-02T00:00:00.000Z","kind":"message","by":"w","idempotencyKey":"\\u0066oo"}\n',
      );
      fs.appendFileSync(
        file,
        '{"seq":4,"ts":"2027-01-02T00:00:00.000Z","kind":"message","by":"w","idempotencyKey":"a\\/b"}\n',
      );
      const complexKey = 'k-"中"-\\1';
      const complex = await appendEvent("esc", {
        kind: "message",
        by: "w",
        idempotencyKey: complexKey,
      });

      const unicodeHit = await appendEvent("esc", {
        kind: "message",
        by: "w",
        idempotencyKey: "foo",
      });
      expect(unicodeHit.seq).toBe(3);

      const slashHit = await appendEvent("esc", {
        kind: "message",
        by: "w",
        idempotencyKey: "a/b",
      });
      expect(slashHit.seq).toBe(4);

      const complexHit = await appendEvent("esc", {
        kind: "message",
        by: "w",
        idempotencyKey: complexKey,
      });
      expect(complexHit.seq).toBe(complex.seq);

      // Torn tail containing a key must be truncated before idempotency lookup.
      fs.appendFileSync(
        file,
        '{"seq":99,"kind":"message","by":"w","idempotencyKey":"torn-key"',
      );
      const afterTorn = await appendEvent("esc", {
        kind: "message",
        by: "w",
        idempotencyKey: "torn-key",
      });
      expect(afterTorn.seq).toBe(complex.seq + 1);
    });
  });
});
