import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendEvent,
  createChannel as coreCreateChannel,
  pidAlive,
  readChannelEvents,
  reduceWorkerRegistry,
} from "@mindfoldhq/trellis-core/channel";

const spawnMock = vi.fn();
const sendMock = vi.fn();

vi.mock("../../src/commands/channel/spawn.js", () => ({
  channelSpawn: (...args: unknown[]) => spawnMock(...args),
}));

vi.mock("../../src/commands/channel/send.js", () => ({
  channelSend: (...args: unknown[]) => sendMock(...args),
}));

import type { WorkerAdapter } from "../../src/commands/channel/adapters/index.js";
import { createChannel } from "../../src/commands/channel/create.js";
import { channelKill } from "../../src/commands/channel/kill.js";
import { channelRm } from "../../src/commands/channel/rm.js";
import { channelRun } from "../../src/commands/channel/run.js";
import {
  channelDir,
  projectKey,
  workerFile,
} from "../../src/commands/channel/store/paths.js";
import { runInboxWatcher } from "../../src/commands/channel/supervisor/inbox.js";
import { createShutdown } from "../../src/commands/channel/supervisor/shutdown.js";
import { applyParseResult } from "../../src/commands/channel/supervisor/stdout.js";
import { TurnTracker } from "../../src/commands/channel/supervisor/turns.js";
import { scheduleSupervisorTimeoutWarning } from "../../src/commands/channel/supervisor/warning.js";

const noop = (): void => undefined;

function fakeChild() {
  return {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  } as never;
}

function spawnSleeper(): ChildProcess {
  return spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
    stdio: "ignore",
  });
}

async function waitForExit(pid: number, timeoutMs = 2500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !pidAlive(pid);
}

describe("channel supervisor multi-turn & CLI lifecycle fixes", () => {
  let tmpDir: string;
  let projectDir: string;
  let oldRoot: string | undefined;
  let oldProject: string | undefined;
  let oldExitCode: number | string | null | undefined;
  let childrenToClean: ChildProcess[];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-channel-multiturn-"),
    );
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    oldRoot = process.env.TRELLIS_CHANNEL_ROOT;
    oldProject = process.env.TRELLIS_CHANNEL_PROJECT;
    oldExitCode = process.exitCode;
    process.env.TRELLIS_CHANNEL_ROOT = path.join(tmpDir, "channels");
    delete process.env.TRELLIS_CHANNEL_PROJECT;
    process.exitCode = 0;
    childrenToClean = [];
    spawnMock.mockReset();
    sendMock.mockReset();
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    for (const child of childrenToClean) {
      if (child.pid && pidAlive(child.pid)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // already gone
        }
        await once(child, "exit").catch(() => undefined);
      }
    }
    vi.restoreAllMocks();
    process.exitCode = oldExitCode;
    if (oldRoot === undefined) delete process.env.TRELLIS_CHANNEL_ROOT;
    else process.env.TRELLIS_CHANNEL_ROOT = oldRoot;
    if (oldProject === undefined) delete process.env.TRELLIS_CHANNEL_PROJECT;
    else process.env.TRELLIS_CHANNEL_PROJECT = oldProject;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("keeps Turn-2 warnings active and synthesizes terminal error on Turn-2 cold exit", async () => {
    const proj = projectKey(projectDir);
    await createChannel("mt-crash", { by: "main" });
    await appendEvent("mt-crash", { kind: "spawned", by: "main", as: "w" }, proj);

    const child = fakeChild();
    const shutdown = createShutdown({
      channelName: "mt-crash",
      workerName: "w",
      log: { write: noop },
      getChild: () => child,
      graceMs: 25,
      project: proj,
    });
    const tracker = new TurnTracker();

    // Turn 1 completes normally.
    tracker.begin(2);
    shutdown.markTurnStarted();
    await applyParseResult(
      "mt-crash",
      "w",
      { events: [{ kind: "done", payload: { turnId: "msg:2" } }] },
      child,
      shutdown,
      tracker,
      proj,
    );
    expect(shutdown.hasActiveTurnCompleted()).toBe(true);
    expect(shutdown.hasTerminalEvent()).toBe(false);

    // Turn 2 starts; warning timer must still fire.
    tracker.begin(3);
    shutdown.markTurnStarted();
    expect(shutdown.hasActiveTurnCompleted()).toBe(false);

    const cancel = scheduleSupervisorTimeoutWarning({
      channelName: "mt-crash",
      workerName: "w",
      timeoutMs: 5_000,
      shutdown,
      isChildExited: () => false,
      log: { write: noop },
      project: proj,
    });

    const deadline = Date.now() + 500;
    while (Date.now() < deadline) {
      const evs = await readChannelEvents({
        channel: "mt-crash",
        projectKey: proj,
      });
      if (evs.some((e) => e.kind === "supervisor_warning")) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    cancel();

    // Turn 2 exits abnormally without emitting done/error.
    await shutdown.finalizeOnExit(1, null);
    expect(shutdown.hasTerminalEvent()).toBe(true);

    const events = await readChannelEvents({
      channel: "mt-crash",
      projectKey: proj,
    });
    expect(events.some((e) => e.kind === "supervisor_warning")).toBe(true);
    expect(
      events.some(
        (e) =>
          e.kind === "error" &&
          e.synthesized === true &&
          e.exit_code === 1,
      ),
    ).toBe(true);

    const reg = reduceWorkerRegistry(events);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "error",
      terminal: true,
    });
  });

  it("ignores stale aborted turnId and mismatched generation in TurnTracker and applyParseResult", async () => {
    const proj = projectKey(projectDir);
    await createChannel("mt-turns", { by: "main" });

    const tracker = new TurnTracker();
    const first = tracker.begin(10);
    const aborted = tracker.abortCurrent();
    expect(aborted?.turnId).toBe(first.turnId);
    expect(tracker.isAbortedTurn(first.turnId)).toBe(true);

    const second = tracker.begin(11);
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(tracker.finish({ turnId: first.turnId })).toBeUndefined();
    expect(
      tracker.finish({ turnId: second.turnId, generation: first.generation }),
    ).toBeUndefined();
    expect(tracker.current()?.turnId).toBe(second.turnId);

    const shutdown = createShutdown({
      channelName: "mt-turns",
      workerName: "w",
      log: { write: noop },
      getChild: () => fakeChild(),
      graceMs: 25,
      project: proj,
    });
    await applyParseResult(
      "mt-turns",
      "w",
      { events: [{ kind: "done", payload: { turnId: first.turnId } }] },
      fakeChild(),
      shutdown,
      tracker,
      proj,
    );

    expect(tracker.current()?.turnId).toBe(second.turnId);
    expect(shutdown.hasActiveTurnCompleted()).toBe(false);
    const events = await readChannelEvents({
      channel: "mt-turns",
      projectKey: proj,
    });
    expect(events.filter((e) => e.kind === "turn_finished")).toHaveLength(0);
  });

  it("emits durable readiness-timeout error and advances inbox cursor", async () => {
    const proj = projectKey(projectDir);
    await createChannel("mt-ready", { by: "main" });
    const msg = await appendEvent(
      "mt-ready",
      { kind: "message", by: "main", to: "w", text: "hello" },
      proj,
    );

    const abort = new AbortController();
    const adapter: WorkerAdapter = {
      provider: "claude",
      createCtx: () => ({}),
      buildArgs: () => [],
      parseLine: () => ({ events: [] }),
      isReady: () => false,
      encodeUserMessage: (t) => t,
      encodeInterruptMessage: (t) => t,
    };

    const watcher = runInboxWatcher({
      channelName: "mt-ready",
      workerName: "w",
      adapter,
      ctx: {},
      child: fakeChild(),
      signal: abort.signal,
      readinessTimeoutMs: 50,
      project: proj,
    });

    const deadline = Date.now() + 800;
    while (Date.now() < deadline) {
      const evs = await readChannelEvents({
        channel: "mt-ready",
        projectKey: proj,
      });
      if (
        evs.some(
          (e) =>
            e.kind === "error" &&
            (e.detail as { reason?: string } | undefined)?.reason ===
              "readiness-timeout",
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    abort.abort();
    await watcher;

    const events = await readChannelEvents({
      channel: "mt-ready",
      projectKey: proj,
    });
    const errEvent = events.find((e) => e.kind === "error");
    expect(errEvent).toMatchObject({
      kind: "error",
      by: "w",
      worker: "w",
      detail: { reason: "readiness-timeout", messageSeq: msg.seq },
    });
    const cursor = fs.readFileSync(
      workerFile("mt-ready", "w", "inbox-cursor", proj),
      "utf-8",
    );
    expect(Number(cursor.trim())).toBe(msg.seq);
  });

  it("channelKill dead-supervisor emits synthesized terminal error and kills orphan worker-pid", async () => {
    const proj = projectKey(projectDir);
    await createChannel("mt-kill", { by: "main" });
    await appendEvent("mt-kill", { kind: "spawned", by: "main", as: "w" }, proj);

    const orphan = spawnSleeper();
    childrenToClean.push(orphan);
    expect(orphan.pid).toBeDefined();

    fs.writeFileSync(workerFile("mt-kill", "w", "pid", proj), "999999");
    fs.writeFileSync(
      workerFile("mt-kill", "w", "worker-pid", proj),
      String(orphan.pid),
    );
    fs.writeFileSync(
      workerFile("mt-kill", "w", "reservation", proj),
      JSON.stringify({ channel: "mt-kill", worker: "w" }),
    );
    fs.writeFileSync(
      workerFile("mt-kill", "w", "shutdown-reason", proj),
      "explicit-kill\n",
    );
    const originalKill = process.kill.bind(process);
    vi.spyOn(process, "kill").mockImplementation((pid, sig) => {
      if (pid === 999999) {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      }
      return originalKill(pid, sig);
    });

    await channelKill("mt-kill", { as: "w" });

    expect(await waitForExit(orphan.pid as number)).toBe(true);
    expect(
      fs.existsSync(workerFile("mt-kill", "w", "reservation", proj)),
    ).toBe(false);
    expect(
      fs.existsSync(workerFile("mt-kill", "w", "shutdown-reason", proj)),
    ).toBe(false);
    const events = await readChannelEvents({
      channel: "mt-kill",
      projectKey: proj,
    });
    const errEvent = events.find((e) => e.kind === "error");
    expect(errEvent).toMatchObject({
      kind: "error",
      by: "supervisor:w",
      worker: "w",
      synthesized: true,
    });
    const reg = reduceWorkerRegistry(events);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "error",
      terminal: true,
    });
  });

  it("channelRm and createChannel({ force: true }) terminate surviving worker-pid processes", async () => {
    const proj = projectKey(projectDir);

    await createChannel("mt-rm", { by: "main" });
    const orphan1 = spawnSleeper();
    childrenToClean.push(orphan1);
    fs.writeFileSync(
      workerFile("mt-rm", "w", "worker-pid", proj),
      String(orphan1.pid),
    );
    await channelRm("mt-rm", { force: true, project: proj });
    expect(await waitForExit(orphan1.pid as number)).toBe(true);
    expect(fs.existsSync(channelDir("mt-rm", proj))).toBe(false);

    await coreCreateChannel({ channel: "mt-force", by: "main" });
    const orphan2 = spawnSleeper();
    childrenToClean.push(orphan2);
    fs.writeFileSync(
      workerFile("mt-force", "w", "worker-pid", proj),
      String(orphan2.pid),
    );
    await coreCreateChannel({
      channel: "mt-force",
      by: "main",
      force: true,
    });
    expect(await waitForExit(orphan2.pid as number)).toBe(true);
  });

  it("channelRun catches immediate done and supervisor error/killed written before waitForDone starts", async () => {
    const proj = projectKey(projectDir);

    spawnMock.mockImplementation(async () => ({
      pid: 1234,
      log: "w.log",
      worker: "w",
    }));
    sendMock.mockImplementation(async (name: string) => {
      await appendEvent(name, { kind: "message", by: "w", text: "ok" }, proj);
      await appendEvent(name, { kind: "done", by: "w" }, proj);
    });
    await channelRun({ name: "run-fast-done", as: "w", timeoutMs: 2000 });
    expect(fs.existsSync(channelDir("run-fast-done", proj))).toBe(false);

    sendMock.mockImplementation(async (name: string) => {
      await appendEvent(
        name,
        {
          kind: "error",
          by: "supervisor:w",
          worker: "w",
          message: "crash before wait",
          synthesized: true,
        },
        proj,
      );
    });
    await expect(
      channelRun({ name: "run-sup-error", as: "w", timeoutMs: 2000 }),
    ).rejects.toThrow(/crash before wait/);
    expect(fs.existsSync(channelDir("run-sup-error", proj))).toBe(true);

    sendMock.mockImplementation(async (name: string) => {
      await appendEvent(
        name,
        {
          kind: "killed",
          by: "supervisor:w",
          worker: "w",
          reason: "crash",
        },
        proj,
      );
    });
    await expect(
      channelRun({ name: "run-sup-killed", as: "w", timeoutMs: 2000 }),
    ).rejects.toThrow(/killed before done: crash/);
    expect(fs.existsSync(channelDir("run-sup-killed", proj))).toBe(true);

    sendMock.mockImplementation(async (name: string) => {
      await appendEvent(
        name,
        {
          kind: "killed",
          by: "cli:kill",
          worker: "other",
          reason: "explicit-kill",
        },
        proj,
      );
      await appendEvent(
        name,
        {
          kind: "killed",
          by: "cli:kill",
          worker: "w",
          reason: "explicit-kill",
        },
        proj,
      );
    });
    await expect(
      channelRun({ name: "run-cli-kill", as: "w", timeoutMs: 2000 }),
    ).rejects.toThrow(/killed before done: explicit-kill/);
  });
});
