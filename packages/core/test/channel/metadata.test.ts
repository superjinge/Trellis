import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addChannelContext,
  clearChannelTitle,
  createChannel,
  deleteChannelContext,
  listChannelContext,
  parseChannelType,
  readChannelEvents,
  readChannelMetadata,
  reduceChannelMetadata,
  sendMessage,
  setChannelTitle,
  summarizeChannelHeadTail,
} from "../../src/channel/index.js";
import { eventsPath } from "../../src/channel/internal/store/paths.js";
import { setupChannelTmp, type TmpEnv } from "./setup.js";

describe("reduceChannelMetadata", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupChannelTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("projects type/description/labels/context from create event", async () => {
    await createChannel({
      channel: "meta",
      by: "main",
      type: "forum",
      description: "Test feed",
      labels: ["x", "y"],
      context: [
        { type: "file", path: "/abs/a.md" },
        { type: "raw", text: "note" },
      ],
    });
    const md = await readChannelMetadata({ channel: "meta" });
    expect(md).toMatchObject({
      type: "forum",
      description: "Test feed",
      labels: ["x", "y"],
    });
    expect(md.context).toHaveLength(2);
    expect(md.title).toBeUndefined();
  });

  it("does not normalize legacy type:'thread'/'threads' to 'forum'", () => {
    const fromThread = reduceChannelMetadata([
      {
        seq: 1,
        ts: "2026-05-13T00:00:00.000Z",
        kind: "create",
        by: "main",
        type: "thread",
      },
    ]);
    const fromThreads = reduceChannelMetadata([
      {
        seq: 1,
        ts: "2026-05-13T00:00:00.000Z",
        kind: "create",
        by: "main",
        type: "threads",
      },
    ]);
    expect(fromThread.type).toBe("chat");
    expect(fromThreads.type).toBe("chat");
  });

  it("reads legacy linkedContext into normalized context", () => {
    const md = reduceChannelMetadata([
      {
        seq: 1,
        ts: "2026-05-13T00:00:00.000Z",
        kind: "create",
        by: "main",
        type: "forum",
        linkedContext: [
          { type: "file", path: "/abs/legacy.md" },
          { type: "raw", text: "legacy" },
        ],
      },
    ]);
    expect(md.context).toEqual([
      { type: "file", path: "/abs/legacy.md" },
      { type: "raw", text: "legacy" },
    ]);
  });

  it("rejects '--type thread'/'--type threads' with helpful error", () => {
    expect(() => parseChannelType("thread")).toThrow(/Use '--type forum'/);
    expect(() => parseChannelType("threads")).toThrow(/Use '--type forum'/);
  });

  it("rejects legacy type values at the core create boundary", async () => {
    await expect(
      createChannel({
        channel: "legacy-thread",
        by: "main",
        type: "thread" as "forum",
      }),
    ).rejects.toThrow(/Use '--type forum'/);
    await expect(
      createChannel({
        channel: "legacy-threads",
        by: "main",
        type: "threads" as "forum",
      }),
    ).rejects.toThrow(/Use '--type forum'/);
  });

  it("projects channel-level context add/delete", async () => {
    await createChannel({ channel: "ctx", by: "main", type: "forum" });
    await addChannelContext({
      channel: "ctx",
      by: "main",
      context: [{ type: "raw", text: "first" }],
    });
    await addChannelContext({
      channel: "ctx",
      by: "main",
      context: [{ type: "file", path: "/abs/two.md" }],
    });
    let listed = await listChannelContext({ channel: "ctx" });
    expect(listed).toHaveLength(2);

    await deleteChannelContext({
      channel: "ctx",
      by: "main",
      context: [{ type: "raw", text: "first" }],
    });
    listed = await listChannelContext({ channel: "ctx" });
    expect(listed).toEqual([{ type: "file", path: "/abs/two.md" }]);

    // raw event log retains the full history
    const events = await readChannelEvents({ channel: "ctx" });
    expect(events.filter((e) => e.kind === "context")).toHaveLength(3);
  });

  it("projects channel title set/clear", async () => {
    await createChannel({ channel: "named", by: "main", type: "forum" });
    await setChannelTitle({
      channel: "named",
      by: "main",
      title: "Readable Title",
    });
    let md = await readChannelMetadata({ channel: "named" });
    expect(md.title).toBe("Readable Title");

    await clearChannelTitle({ channel: "named", by: "main" });
    md = await readChannelMetadata({ channel: "named" });
    expect(md.title).toBeUndefined();
  });

  it("validates origin and meta at the event boundary", async () => {
    await createChannel({ channel: "base-validation", by: "main" });
    await expect(
      sendMessage({
        channel: "base-validation",
        by: "main",
        text: "invalid origin",
        origin: "bad-origin" as "cli",
      }),
    ).rejects.toThrow(/Invalid origin/);
    await expect(
      sendMessage({
        channel: "base-validation",
        by: "main",
        text: "invalid meta",
        meta: [] as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow(/meta must be a plain JSON object/);
    await expect(
      sendMessage({
        channel: "base-validation",
        by: "main",
        text: "invalid meta null",
        meta: null as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow(/meta must be a plain JSON object/);
    await expect(
      sendMessage({
        channel: "base-validation",
        by: "main",
        text: "invalid meta primitive",
        meta: "x" as unknown as Record<string, unknown>,
      }),
    ).rejects.toThrow(/meta must be a plain JSON object/);
  });

  describe("summarizeChannelHeadTail", () => {
    it("returns null for missing or empty channel when projectKey is provided", async () => {
      await expect(
        summarizeChannelHeadTail({ channel: "does-not-exist", projectKey: "empty-proj" }),
      ).resolves.toBeNull();

      await createChannel({ channel: "empty-file", by: "main" });
      fs.writeFileSync(eventsPath("empty-file"), "");
      await expect(
        summarizeChannelHeadTail({ channel: "empty-file" }),
      ).resolves.toBeNull();
    });

    it("summarizes covered small channels matching reduceChannelMetadata", async () => {
      await createChannel({
        channel: "small-forum",
        by: "main",
        type: "forum",
        task: "01-02-test",
        description: "Desc",
        ephemeral: true,
      });
      await setChannelTitle({
        channel: "small-forum",
        by: "main",
        title: "Forum Title",
      });
      await sendMessage({ channel: "small-forum", by: "main", text: "hi" });

      const summary = await summarizeChannelHeadTail({ channel: "small-forum" });
      const md = await readChannelMetadata({ channel: "small-forum" });
      expect(summary).toMatchObject({
        name: "small-forum",
        task: "01-02-test",
        type: md.type,
        title: md.title,
        description: md.description,
        lastEventKind: "message",
        totalEvents: 3,
        ephemeral: true,
      });
    });

    it("detects mid-file title set and clear beyond head+tail window", async () => {
      await createChannel({
        channel: "mid-title",
        by: "main",
        type: "forum",
        description: "Original desc",
      });
      await setChannelTitle({
        channel: "mid-title",
        by: "main",
        title: "Mid Title",
      });
      const file = eventsPath("mid-title");
      const filler: string[] = [];
      for (let seq = 3; seq <= 40; seq++) {
        filler.push(
          JSON.stringify({
            seq,
            ts: "2027-01-01T00:00:01.000Z",
            kind: "message",
            by: "main",
            text: `msg-${seq}`,
          }),
        );
      }
      fs.appendFileSync(file, filler.join("\n") + "\n");

      const afterSet = await summarizeChannelHeadTail({ channel: "mid-title" });
      expect(afterSet).toMatchObject({
        type: "forum",
        title: "Mid Title",
        description: "Original desc",
        totalEvents: 40,
        lastEventKind: "message",
      });

      // Now clear title mid-file and append 30 more messages past tail window.
      fs.appendFileSync(
        file,
        JSON.stringify({
          seq: 41,
          ts: "2027-01-01T00:00:02.000Z",
          kind: "channel",
          by: "main",
          action: "title",
          title: null,
        }) + "\n",
      );
      const more: string[] = [];
      for (let seq = 42; seq <= 70; seq++) {
        more.push(
          JSON.stringify({
            seq,
            ts: "2027-01-01T00:00:03.000Z",
            kind: "message",
            by: "main",
            text: `msg-${seq}`,
          }),
        );
      }
      fs.appendFileSync(file, more.join("\n") + "\n");

      const afterClear = await summarizeChannelHeadTail({ channel: "mid-title" });
      expect(afterClear?.title).toBeUndefined();
      expect(afterClear?.description).toBe("Original desc");
      expect(afterClear?.totalEvents).toBe(70);
    });

    it("detects title override straddling 256KB chunk boundary and unicode escapes", async () => {
      await createChannel({ channel: "straddle-title", by: "main", type: "chat" });
      const file = eventsPath("straddle-title");
      const chunkBoundary = 256 * 1024;
      let seq = 2;
      // Fill up to just below 256KB so we can place `"chan" | "nel"` across byte 262144.
      while (fs.statSync(file).size < chunkBoundary - 300) {
        fs.appendFileSync(
          file,
          JSON.stringify({
            seq: seq++,
            ts: "2027-01-01T00:00:01.000Z",
            kind: "message",
            by: "main",
            text: "x".repeat(200),
          }) + "\n",
        );
      }
      const prefix = `{"seq":${seq + 1},"ts":"2027-01-01T00:00:02.000Z","kind":"chan`;
      const basePadLine = JSON.stringify({
        seq,
        ts: "2027-01-01T00:00:01.000Z",
        kind: "message",
        by: "main",
        text: "",
      }) + "\n";
      const curSize = fs.statSync(file).size;
      const targetLineStart = chunkBoundary - Buffer.byteLength(prefix);
      const padTextLen = targetLineStart - curSize - Buffer.byteLength(basePadLine);
      expect(padTextLen).toBeGreaterThanOrEqual(0);
      fs.appendFileSync(
        file,
        JSON.stringify({
          seq: seq++,
          ts: "2027-01-01T00:00:01.000Z",
          kind: "message",
          by: "main",
          text: "p".repeat(padTextLen),
        }) + "\n",
      );
      const titleLine = `{"seq":${seq++},"ts":"2027-01-01T00:00:02.000Z","kind":"channel","by":"main","action":"title","title":"Straddled Title"}\n`;
      const titleStart = fs.statSync(file).size;
      expect(titleStart + Buffer.byteLength(prefix)).toBe(chunkBoundary);
      fs.appendFileSync(file, titleLine);

      const tailPad: string[] = [];
      for (let i = 0; i < 30; i++) {
        tailPad.push(
          JSON.stringify({
            seq: seq++,
            ts: "2027-01-01T00:00:04.000Z",
            kind: "message",
            by: "main",
            text: `tail-${i}`,
          }),
        );
      }
      fs.appendFileSync(file, tailPad.join("\n") + "\n");

      const straddled = await summarizeChannelHeadTail({ channel: "straddle-title" });
      expect(straddled?.title).toBe("Straddled Title");
      expect(straddled?.totalEvents).toBe(seq - 1);

      // Now append a unicode-escaped title event and push it outside the tail window.
      const escapedLine = `{"seq":${seq++},"ts":"2027-01-01T00:00:05.000Z","kind":"\\u0063hannel","by":"main","action":"\\u0074itle","title":"Escaped Title"}\n`;
      const moreTail: string[] = [];
      for (let i = 0; i < 30; i++) {
        moreTail.push(
          JSON.stringify({
            seq: seq++,
            ts: "2027-01-01T00:00:06.000Z",
            kind: "message",
            by: "main",
            text: `tail2-${i}`,
          }),
        );
      }
      fs.appendFileSync(file, escapedLine + moreTail.join("\n") + "\n");

      const expected = await readChannelMetadata({ channel: "straddle-title" });
      const summary = await summarizeChannelHeadTail({ channel: "straddle-title" });
      expect(summary?.title).toBe(expected.title);
      expect(summary?.title).toBe("Escaped Title");
      expect(summary?.totalEvents).toBe(seq - 1);
    });

    it("accurately counts non-contiguous events and summarizes 50k-event logs", async () => {
      await createChannel({ channel: "gapped", by: "main" });
      const gapFile = eventsPath("gapped");
      const gapLines: string[] = [];
      for (let i = 1; i <= 25; i++) {
        gapLines.push(
          JSON.stringify({
            seq: i * 10,
            ts: "2027-01-01T00:00:01.000Z",
            kind: "message",
            by: "main",
            text: `g-${i}`,
          }),
        );
      }
      // Include a trailing line without newline to verify accurate counting.
      fs.appendFileSync(gapFile, gapLines.join("\n"));
      const gapSummary = await summarizeChannelHeadTail({ channel: "gapped" });
      expect(gapSummary?.totalEvents).toBe(26);

      await createChannel({ channel: "big-sum", by: "main", type: "forum" });
      const bigFile = eventsPath("big-sum");
      const bigLines: string[] = [];
      for (let seq = 2; seq <= 50000; seq++) {
        bigLines.push(
          seq === 25000
            ? JSON.stringify({
                seq,
                ts: "2027-01-01T00:00:01.000Z",
                kind: "channel",
                by: "main",
                action: "title",
                title: "Mid 50k Title",
              })
            : JSON.stringify({
                seq,
                ts: "2027-01-01T00:00:01.000Z",
                kind: "message",
                by: "main",
                text: `payload-${seq}`,
              }),
        );
      }
      fs.appendFileSync(bigFile, bigLines.join("\n") + "\n");

      const bigSummary = await summarizeChannelHeadTail({ channel: "big-sum" });
      expect(bigSummary).toMatchObject({
        type: "forum",
        title: "Mid 50k Title",
        totalEvents: 50000,
        lastEventKind: "message",
      });
    });

    it("preserves title line start across 3x256KB chunks with no newline in middle chunk", async () => {
      await createChannel({ channel: "three-chunk-title", by: "main", type: "chat" });
      const file = eventsPath("three-chunk-title");
      const chunk = 256 * 1024;
      const headSize = fs.statSync(file).size;
      const prefix = JSON.stringify({
        seq: 2,
        ts: "2027-01-01T00:00:01.000Z",
        kind: "message",
        by: "main",
        text: "h".repeat(chunk - headSize - 200),
      }) + "\n";
      fs.appendFileSync(file, prefix);
      const startOfLong = fs.statSync(file).size;
      expect(startOfLong).toBeLessThan(chunk);
      // Place "title" in chunk 1, pad past 256KB into chunk 2 with NO newline,
      // place "kind":"channel" mid-chunk 2, and close the line in chunk 3.
      const part1 = `{"seq":3,"ts":"2027-01-01T00:00:02.000Z","action":"title","title":"Three Chunk Title","pad":"`;
      const padToChunk2Mid = Math.max(100, chunk + 10000 - startOfLong - Buffer.byteLength(part1));
      const afterKindPad = chunk + 20000;
      const longTitleLine =
        part1 +
        "a".repeat(padToChunk2Mid) +
        `","kind":"channel","tail":"` +
        "b".repeat(afterKindPad) +
        `"}\n`;
      expect(startOfLong + Buffer.byteLength(longTitleLine)).toBeGreaterThan(chunk * 2);
      fs.appendFileSync(file, longTitleLine);

      const tailLines: string[] = [];
      for (let seq = 4; seq <= 35; seq++) {
        tailLines.push(
          JSON.stringify({
            seq,
            ts: "2027-01-01T00:00:03.000Z",
            kind: "message",
            by: "main",
            text: `after-${seq}`,
          }),
        );
      }
      fs.appendFileSync(file, tailLines.join("\n") + "\n");

      const summary = await summarizeChannelHeadTail({ channel: "three-chunk-title" });
      expect(summary?.title).toBe("Three Chunk Title");
      expect(summary?.totalEvents).toBe(35);
    });

    it("counts exact totalEvents on >256KB log with internal seq gap and consecutive tail", async () => {
      await createChannel({ channel: "big-gap", by: "main", type: "chat" });
      const file = eventsPath("big-gap");
      const lines: string[] = [];
      const pad = "z".repeat(260);
      // seq 1 exists from createChannel; skip seq 2..10 (9 missing), then write seq 11..1000 (990 lines).
      for (let seq = 11; seq <= 1000; seq++) {
        lines.push(
          JSON.stringify({
            seq,
            ts: "2027-01-01T00:00:01.000Z",
            kind: "message",
            by: "main",
            text: `${seq}-${pad}`,
          }),
        );
      }
      fs.appendFileSync(file, lines.join("\n") + "\n");
      expect(fs.statSync(file).size).toBeGreaterThan(256 * 1024);

      const summary = await summarizeChannelHeadTail({ channel: "big-gap" });
      expect(summary?.totalEvents).toBe(991);
    });

    it("recovers 2-chunk split title events when channel or \\u appears past bridge bytes", async () => {
      for (const [name, kindLiteral, expectedTitle] of [
        ["two-chunk-plain", "channel", "Recovered Plain Title"],
        ["two-chunk-esc", "\\u0063hannel", "Recovered Escaped Title"],
      ] as const) {
        await createChannel({ channel: name, by: "main", type: "chat" });
        const file = eventsPath(name);
        const chunk = 256 * 1024;
        const headSize = fs.statSync(file).size;
        const filler =
          JSON.stringify({
            seq: 2,
            ts: "2027-01-01T00:00:01.000Z",
            kind: "message",
            by: "main",
            text: "h".repeat(chunk - headSize - 200),
          }) + "\n";
        fs.appendFileSync(file, filler);
        const startOfTitle = fs.statSync(file).size;
        expect(startOfTitle).toBeLessThan(chunk);
        // Place "kind":"channel" / "\u0063hannel" at 256KB + 20KB (well past BRIDGE_HALF_BYTES = 7).
        const lead = `{"seq":3,"ts":"2027-01-01T00:00:02.000Z","action":"title","title":"${expectedTitle}","pad":"`;
        const padLen = chunk + 20000 - startOfTitle - Buffer.byteLength(lead);
        const line =
          lead + "p".repeat(padLen) + `","kind":"${kindLiteral}"}\n`;
        fs.appendFileSync(file, line);

        const tailLines: string[] = [];
        for (let seq = 4; seq <= 35; seq++) {
          tailLines.push(
            JSON.stringify({
              seq,
              ts: "2027-01-01T00:00:03.000Z",
              kind: "message",
              by: "main",
              text: `tail-${seq}`,
            }),
          );
        }
        fs.appendFileSync(file, tailLines.join("\n") + "\n");

        const summary = await summarizeChannelHeadTail({ channel: name });
        expect(summary?.title).toBe(expectedTitle);
        expect(summary?.totalEvents).toBe(35);
      }
    });
  });
});
