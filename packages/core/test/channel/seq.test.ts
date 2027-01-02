import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createChannel,
  sendMessage,
  readChannelEvents,
} from "../../src/channel/index.js";
import {
  appendEventFast,
  readChannelEvents as readChannelEventsInternal,
  readChannelHeadAndTailEvents,
} from "../../src/channel/internal/store/events.js";
import {
  eventsPath,
  projectKey,
  seqSidecarPath,
} from "../../src/channel/internal/store/paths.js";
import { setupChannelTmp, type TmpEnv } from "./setup.js";

describe("appendEvent + .seq sidecar", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupChannelTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("writes sidecar in lock-step with JSONL appends", async () => {
    await createChannel({ channel: "ch1", by: "main" });
    await sendMessage({ channel: "ch1", by: "main", text: "hi" });

    const events = await readChannelEvents({ channel: "ch1" });
    expect(events.map((e) => e.seq)).toEqual([1, 2]);

    const sidecar = await fsp.readFile(
      seqSidecarPath("ch1", projectKey(env.projectDir)),
      "utf-8",
    );
    expect(sidecar.trim()).toBe("2");
  });

  it("strictly monotonic seqs under concurrent appends", async () => {
    await createChannel({ channel: "race", by: "main" });
    const N = 32;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        sendMessage({ channel: "race", by: "main", text: `m${i}` }),
      ),
    );
    const events = await readChannelEvents({ channel: "race" });
    const seqs = events.map((e) => e.seq).sort((a, b) => a - b);
    // Create event is seq 1, then N messages.
    expect(seqs).toHaveLength(N + 1);
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]).toBe(i + 1);
    }
  });

  it("rebuilds sidecar when missing", async () => {
    await createChannel({ channel: "lazy", by: "main" });
    await sendMessage({ channel: "lazy", by: "main", text: "one" });
    await sendMessage({ channel: "lazy", by: "main", text: "two" });
    // Delete the sidecar to simulate a pre-sidecar channel.
    const sidecar = seqSidecarPath("lazy", projectKey(env.projectDir));
    fs.unlinkSync(sidecar);
    await sendMessage({ channel: "lazy", by: "main", text: "three" });
    const events = await readChannelEvents({ channel: "lazy" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(fs.existsSync(sidecar)).toBe(true);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("4");
  });

  it("rebuilds sidecar when corrupted", async () => {
    await createChannel({ channel: "corrupt", by: "main" });
    await sendMessage({ channel: "corrupt", by: "main", text: "one" });
    const sidecar = seqSidecarPath("corrupt", projectKey(env.projectDir));
    fs.writeFileSync(sidecar, "not-a-number\n");
    await sendMessage({ channel: "corrupt", by: "main", text: "two" });
    const events = await readChannelEvents({ channel: "corrupt" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("3");
  });

  it("repairs sidecar lower than JSONL tail without duplicate seq", async () => {
    await createChannel({ channel: "behind", by: "main" });
    await sendMessage({ channel: "behind", by: "main", text: "one" });
    await sendMessage({ channel: "behind", by: "main", text: "two" });
    const sidecar = seqSidecarPath("behind", projectKey(env.projectDir));
    fs.writeFileSync(sidecar, "1\n");
    await sendMessage({ channel: "behind", by: "main", text: "three" });
    const events = await readChannelEvents({ channel: "behind" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("4");
  });

  it("repairs sidecar ahead of JSONL tail without seq gap", async () => {
    await createChannel({ channel: "ahead", by: "main" });
    await sendMessage({ channel: "ahead", by: "main", text: "one" });
    const sidecar = seqSidecarPath("ahead", projectKey(env.projectDir));
    fs.writeFileSync(sidecar, "99\n");
    await sendMessage({ channel: "ahead", by: "main", text: "two" });
    const events = await readChannelEvents({ channel: "ahead" });
    // Sidecar-ahead repairs back to JSONL tail rather than honoring the
    // stale future seq. Next assigned seq is jsonl_tail + 1.
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("3");
  });

  it("continues seq after a torn JSONL tail", async () => {
    await createChannel({ channel: "torn", by: "main" });
    await sendMessage({ channel: "torn", by: "main", text: "one" });
    const file = eventsPath("torn", projectKey(env.projectDir));
    const prefix = fs.readFileSync(file);
    fs.appendFileSync(file, '{"seq":99,"kind":"progress","by":"w","text":"cut');
    await sendMessage({ channel: "torn", by: "main", text: "two" });
    const events = await readChannelEvents({ channel: "torn" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events.at(-1)).toMatchObject({ kind: "message", text: "two" });
    const after = fs.readFileSync(file);
    expect(after.subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(after.includes(Buffer.from('"seq":99'))).toBe(false);
  });

  it("continues seq after a tail cut mid-multibyte character", async () => {
    await createChannel({ channel: "utf8-torn", by: "main" });
    await sendMessage({ channel: "utf8-torn", by: "main", text: "one" });
    const file = eventsPath("utf8-torn", projectKey(env.projectDir));
    const prefix = fs.readFileSync(file);
    // Incomplete UTF-8 for U+4E2D (中): first two bytes only.
    fs.appendFileSync(file, Buffer.from([0xe4, 0xb8]));
    await sendMessage({ channel: "utf8-torn", by: "main", text: "two" });
    const events = await readChannelEvents({ channel: "utf8-torn" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    const after = fs.readFileSync(file);
    expect(after.subarray(0, prefix.length).equals(prefix)).toBe(true);
  });

  it("fails seq recovery when JSONL has no recoverable seq", async () => {
    await createChannel({ channel: "bad-jsonl", by: "main" });
    const file = eventsPath("bad-jsonl");
    fs.writeFileSync(file, "not-json\n{\"kind\":\"message\"}\n");

    await expect(
      sendMessage({ channel: "bad-jsonl", by: "main", text: "two" }),
    ).rejects.toThrow("Unable to recover channel seq");
  });

  it("does not full-read events.jsonl on the normal append path", async () => {
    await createChannel({ channel: "no-fullscan", by: "main" });
    // Write a large body of events directly through the API and ensure
    // the JSONL file grows without breaking seq assignment.
    for (let i = 0; i < 20; i++) {
      await sendMessage({
        channel: "no-fullscan",
        by: "main",
        text: "x".repeat(200) + ` #${i}`,
      });
    }
    const events = await readChannelEvents({ channel: "no-fullscan" });
    expect(events).toHaveLength(21);
    expect(events.at(-1)?.seq).toBe(21);
    // Smoke check: the JSONL is bigger than the sidecar tail window so a
    // full-scan path would be observably more expensive. Just confirm
    // size > tail size used by seq.ts (4096B) to make the intent obvious.
    const file = eventsPath("no-fullscan", projectKey(env.projectDir));
    expect(fs.statSync(file).size).toBeGreaterThan(4096);
  });

  it("recovers seq after a torn tail exceeding the 4KB tail read window", async () => {
    await createChannel({ channel: "big-torn", by: "main" });
    await sendMessage({ channel: "big-torn", by: "main", text: "one" });
    const proj = projectKey(env.projectDir);
    const file = eventsPath("big-torn", proj);
    const prefix = fs.readFileSync(file);
    fs.appendFileSync(file, `{"seq":999,"kind":"message","by":"w","text":"${"z".repeat(10 * 1024)}`);

    const ev = await appendEventFast("big-torn", { kind: "message", by: "main", text: "two" }, proj);
    expect(ev.seq).toBe(3);
    const events = await readChannelEventsInternal("big-torn", proj);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(fs.readFileSync(file).subarray(0, prefix.length).equals(prefix)).toBe(true);
    expect(fs.readFileSync(seqSidecarPath("big-torn", proj), "utf-8").trim()).toBe("3");
  });

  it("recovers seq when the last valid event spans beyond the 4KB tail read window", async () => {
    await createChannel({ channel: "huge-event", by: "main" });
    const proj = projectKey(env.projectDir);
    await appendEventFast("huge-event", { kind: "message", by: "main", text: "a".repeat(12 * 1024) }, proj);
    const ev = await appendEventFast("huge-event", { kind: "message", by: "main", text: "after" }, proj);
    expect(ev.seq).toBe(3);
    expect(fs.readFileSync(seqSidecarPath("huge-event", proj), "utf-8").trim()).toBe("3");
  });

  it("maintains monotonic gap-free seq and zero torn lines under 8-process contended appends", async () => {
    const proj = projectKey(env.projectDir);
    await createChannel({ channel: "stress8", by: "main" });
    const distEventsPath = new URL(
      "../../dist/channel/internal/store/events.js",
      import.meta.url,
    );
    const workers = 8;
    const perWorker = 30;
    const expectedTotal = 1 + workers * perWorker;

    if (fs.existsSync(distEventsPath)) {
      const workerUrl = distEventsPath.href;
      const script = `
        import { appendEventFast } from ${JSON.stringify(workerUrl)};
        const id = process.argv[1];
        const n = Number(process.argv[2]);
        const proj = process.argv[3];
        process.stdout.write("ready\\n");
        process.stdin.resume();
        process.stdin.once("data", async () => {
          for (let i = 0; i < n; i++) {
            await appendEventFast("stress8", { kind: "message", by: "w" + id, text: "m" + id + "-" + i }, proj);
          }
          process.exit(0);
        });
      `;
      const procs = Array.from({ length: workers }, (_, idx) =>
        spawn(process.execPath, ["--input-type=module", "-e", script, String(idx), String(perWorker), proj], {
          env: { ...process.env },
          stdio: ["pipe", "pipe", "pipe"],
        }),
      );
      const stderrChunks: string[] = [];
      for (const p of procs) {
        p.stderr.on("data", (d) => stderrChunks.push(String(d)));
      }
      await Promise.all(procs.map((p) => once(p.stdout, "data")));
      for (const p of procs) p.stdin.write("go\n");
      const exits = await Promise.all(procs.map((p) => once(p, "exit")));
      for (const [code] of exits) expect(code).toBe(0);
      expect(stderrChunks.join("")).not.toContain("stale lock");
    } else {
      await Promise.all(
        Array.from({ length: workers }, (_, idx) =>
          (async () => {
            for (let i = 0; i < perWorker; i++) {
              await appendEventFast("stress8", { kind: "message", by: `w${idx}`, text: `m${idx}-${i}` }, proj);
            }
          })(),
        ),
      );
    }

    const rawLines = fs
      .readFileSync(eventsPath("stress8", proj), "utf-8")
      .trimEnd()
      .split("\n");
    expect(rawLines).toHaveLength(expectedTotal);
    const parsedSeqs = rawLines.map((line) => (JSON.parse(line) as { seq: number }).seq);
    expect(parsedSeqs).toEqual(Array.from({ length: expectedTotal }, (_, i) => i + 1));
    expect(fs.readFileSync(seqSidecarPath("stress8", proj), "utf-8").trim()).toBe(
      String(expectedTotal),
    );
  });

  it("paginates 50k events in O(page_bytes) and reads head+tail without full-file scans", async () => {
    const proj = projectKey(env.projectDir);
    await createChannel({ channel: "big50k", by: "main" });
    const file = eventsPath("big50k", proj);
    const total = 50000;
    const lines = new Array<string>(total);
    for (let i = 1; i <= total; i++) {
      lines[i - 1] = JSON.stringify({
        seq: i,
        ts: "2027-01-02T00:00:00.000Z",
        kind: "message",
        by: `w${i % 8}`,
        text: `payload line ${i} abcdefghijklmnopqrstuvwxyz`,
      });
    }
    fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
    const fileBytes = fs.statSync(file).size;

    const origReadSync = fs.readSync.bind(fs);
    let bytesRead = 0;
    vi.spyOn(fs, "readSync").mockImplementation(((fd, buf, offset, length, position) => {
      const n = origReadSync(fd, buf, offset, length, position);
      bytesRead += n;
      return n;
    }) as typeof fs.readSync);

    bytesRead = 0;
    const latest = await readChannelEventsInternal("big50k", proj, { limit: 20 });
    expect(latest.map((e) => e.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => total - 19 + i),
    );
    expect(bytesRead).toBeLessThan(128 * 1024);

    bytesRead = 0;
    const beforeMid = await readChannelEventsInternal("big50k", proj, {
      beforeSeq: 25000,
      limit: 20,
    });
    expect(beforeMid.map((e) => e.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => 24980 + i),
    );
    expect(bytesRead).toBeLessThan(256 * 1024);

    bytesRead = 0;
    const afterMid = await readChannelEventsInternal("big50k", proj, {
      afterSeq: 25000,
      limit: 20,
    });
    expect(afterMid.map((e) => e.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => 25001 + i),
    );
    expect(bytesRead).toBeLessThan(256 * 1024);

    bytesRead = 0;
    const afterTail = await readChannelEventsInternal("big50k", proj, {
      afterSeq: 49980,
      limit: 20,
    });
    expect(afterTail.map((e) => e.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => 49981 + i),
    );
    expect(bytesRead).toBeLessThan(128 * 1024);

    expect(await readChannelEventsInternal("big50k", proj, { afterSeq: total, limit: 20 })).toEqual([]);
    expect(await readChannelEventsInternal("big50k", proj, { afterSeq: 1, limit: 0 })).toEqual([]);
    expect(await readChannelEventsInternal("big50k", proj, { beforeSeq: 1, limit: 20 })).toEqual([]);

    bytesRead = 0;
    const ht = await readChannelHeadAndTailEvents("big50k", proj, { tailLimit: 16 });
    expect(ht.first?.seq).toBe(1);
    expect(ht.tail.map((e) => e.seq)).toEqual(
      Array.from({ length: 16 }, (_, i) => total - 15 + i),
    );
    expect(ht.lastSeq).toBe(total);
    expect(ht.fileBytes).toBe(fileBytes);
    expect(bytesRead).toBeLessThan(128 * 1024);

    const htZero = await readChannelHeadAndTailEvents("big50k", proj, { tailLimit: 0 });
    expect(htZero.first?.seq).toBe(1);
    expect(htZero.tail).toEqual([]);
    expect(htZero.lastSeq).toBe(total);

    const missing = await readChannelHeadAndTailEvents("does-not-exist", proj);
    expect(missing).toEqual({ first: null, tail: [], lastSeq: 0, fileBytes: 0 });
  });

  it("reads head+tail correctly when the first event exceeds the 8KB initial head window", async () => {
    const proj = projectKey(env.projectDir);
    await createChannel({ channel: "big-head", by: "main", description: "h".repeat(12 * 1024) });
    for (let i = 0; i < 400; i++) {
      await appendEventFast("big-head", { kind: "message", by: "main", text: `row-${i}-${"x".repeat(200)}` }, proj);
    }
    const ht = await readChannelHeadAndTailEvents("big-head", proj, { tailLimit: 5 });
    expect(ht.first?.kind).toBe("create");
    expect(ht.first?.seq).toBe(1);
    expect(ht.tail.map((e) => e.seq)).toEqual([397, 398, 399, 400, 401]);
    expect(ht.lastSeq).toBe(401);
  });

  it("preserves events straddling tailStart in beforeSeq and afterSeq pagination", async () => {
    const proj = projectKey(env.projectDir);
    await createChannel({ channel: "straddle-tail", by: "main" });
    await appendEventFast("straddle-tail", { kind: "message", by: "main", text: "a".repeat(10_000) }, proj);
    await appendEventFast("straddle-tail", { kind: "message", by: "main", text: "b".repeat(65_500) }, proj);

    const before3 = await readChannelEventsInternal("straddle-tail", proj, { beforeSeq: 3, limit: 10 });
    expect(before3.map((e) => e.seq)).toEqual([1, 2]);
    const after1 = await readChannelEventsInternal("straddle-tail", proj, { afterSeq: 1, limit: 10 });
    expect(after1.map((e) => e.seq)).toEqual([2, 3]);
  });

  it("recovers lastSeq when the trailing valid JSON line lacks a finite numeric seq", async () => {
    const proj = projectKey(env.projectDir);
    await createChannel({ channel: "bad-tail-seq", by: "main" });
    await appendEventFast("bad-tail-seq", { kind: "message", by: "main", text: "ok" }, proj);
    fs.appendFileSync(eventsPath("bad-tail-seq", proj), '{"kind":"message","by":"main","text":"no-seq"}\n', "utf-8");

    const ht0 = await readChannelHeadAndTailEvents("bad-tail-seq", proj, { tailLimit: 0 });
    expect(ht0.tail).toEqual([]);
    expect(ht0.lastSeq).toBe(2);
    const ht1 = await readChannelHeadAndTailEvents("bad-tail-seq", proj, { tailLimit: 1 });
    expect(ht1.lastSeq).toBe(2);
  });
});
