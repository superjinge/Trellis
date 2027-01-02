import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileSyncMock = vi.fn();

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (...args: unknown[]) => execFileSyncMock(...args),
  };
});

import { appendEvent } from "@mindfoldhq/trellis-core/channel";

import { createChannel } from "../../src/commands/channel/create.js";
import {
  enforceSpawnBudget,
  scanLiveWorkers,
} from "../../src/commands/channel/guard.js";
import { projectKey } from "../../src/commands/channel/store/paths.js";

const noop = (): void => undefined;

interface TmpEnv {
  tmpDir: string;
  projectDir: string;
  channelsRoot: string;
  pk: string;
  oldRoot: string | undefined;
  oldProject: string | undefined;
}

function setup(): TmpEnv {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "trellis-channel-guard-batch-"),
  );
  const projectDir = path.join(tmpDir, "project");
  fs.mkdirSync(projectDir);
  const channelsRoot = path.join(tmpDir, "channels");
  const oldRoot = process.env.TRELLIS_CHANNEL_ROOT;
  const oldProject = process.env.TRELLIS_CHANNEL_PROJECT;
  process.env.TRELLIS_CHANNEL_ROOT = channelsRoot;
  delete process.env.TRELLIS_CHANNEL_PROJECT;
  return {
    tmpDir,
    projectDir,
    channelsRoot,
    pk: projectKey(projectDir),
    oldRoot,
    oldProject,
  };
}

function teardown(env: TmpEnv): void {
  if (env.oldRoot === undefined) delete process.env.TRELLIS_CHANNEL_ROOT;
  else process.env.TRELLIS_CHANNEL_ROOT = env.oldRoot;
  if (env.oldProject === undefined) delete process.env.TRELLIS_CHANNEL_PROJECT;
  else process.env.TRELLIS_CHANNEL_PROJECT = env.oldProject;
  fs.rmSync(env.tmpDir, { recursive: true, force: true });
}

function writePid(
  env: TmpEnv,
  channel: string,
  worker: string,
  pid: number,
): void {
  fs.writeFileSync(
    path.join(env.channelsRoot, env.pk, channel, `${worker}.pid`),
    String(pid),
  );
}

describe("guard batched process verification & single-scan enforcement", () => {
  let env: TmpEnv;

  beforeEach(() => {
    execFileSyncMock.mockReset();
    env = setup();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    vi.spyOn(process, "kill").mockReturnValue(true as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    teardown(env);
  });

  it("spawns zero subprocesses when no live workers exist", async () => {
    await createChannel("empty", { by: "main" });

    const res = await enforceSpawnBudget({
      projectKey: env.pk,
      policy: { idleTimeoutMs: 60_000, maxLiveWorkers: 6 },
    });

    expect(res.remaining).toEqual([]);
    expect(res.allowed).toBe(true);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it("batches distinct candidate PIDs into a single ps call and matches exact worker names", () => {
    if (process.platform === "win32") return;
    const chA = path.join(env.channelsRoot, env.pk, "ch-a");
    const chB = path.join(env.channelsRoot, env.pk, "ch-b");
    fs.mkdirSync(chA, { recursive: true });
    fs.mkdirSync(chB, { recursive: true });
    fs.writeFileSync(
      path.join(chA, "events.jsonl"),
      [
        JSON.stringify({
          seq: 1,
          ts: "2027-01-01T00:00:00.000Z",
          kind: "spawned",
          by: "main",
          as: "w1",
          provider: "claude",
        }),
        JSON.stringify({
          seq: 2,
          ts: "2027-01-01T00:00:00.000Z",
          kind: "spawned",
          by: "main",
          as: "w10",
          provider: "claude",
        }),
      ].join("\n") + "\n",
    );
    fs.writeFileSync(
      path.join(chB, "events.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: "2027-01-01T00:00:00.000Z",
        kind: "spawned",
        by: "main",
        as: "worker-b",
        provider: "claude",
      }) + "\n",
    );

    writePid(env, "ch-a", "w1", 101);
    writePid(env, "ch-a", "w10", 102);
    writePid(env, "ch-b", "worker-b", 103);

    execFileSyncMock.mockReturnValue(
      [
        "  101 node trellis channel __supervisor ch-a w1 /tmp/cfg.json",
        "  102 node trellis channel __supervisor ch-a w100 /tmp/cfg.json",
        "  103 node trellis channel __supervisor ch-b worker-b",
      ].join("\n"),
    );

    const live = scanLiveWorkers({ projectKey: env.pk });
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "ps",
      ["-p", "101,102,103", "-o", "pid=,command="],
      expect.objectContaining({ encoding: "utf-8", timeout: 1000 }),
    );

    const byKey = new Map(
      live.map((w) => [`${w.channel}::${w.workerId}`, w.supervisorVerified]),
    );
    expect(byKey.get("ch-a::w1")).toBe(true);
    expect(byKey.get("ch-a::w10")).toBe(false);
    expect(byKey.get("ch-b::worker-b")).toBe(true);
  });

  it("deduplicates shared PIDs and scans the bucket only once in enforceSpawnBudget", async () => {
    if (process.platform === "win32") return;
    await createChannel("single-scan", { by: "main" });
    await appendEvent(
      "single-scan",
      {
        kind: "spawned",
        by: "main",
        as: "stale",
        ts: "2027-01-01T00:00:00.000Z",
      },
      env.pk,
    );
    await appendEvent(
      "single-scan",
      {
        kind: "spawned",
        by: "main",
        as: "fresh",
        ts: "2027-01-01T00:09:50.000Z",
      },
      env.pk,
    );
    writePid(env, "single-scan", "stale", process.pid);
    writePid(env, "single-scan", "fresh", process.pid);

    execFileSyncMock.mockReturnValue(
      `${process.pid} node trellis channel __supervisor single-scan stale /tmp/cfg\n`,
    );

    const bucketPath = path.join(env.channelsRoot, env.pk);
    const readdirSpy = vi.spyOn(fs, "readdirSync");

    const res = await enforceSpawnBudget({
      projectKey: env.pk,
      policy: { idleTimeoutMs: 60_000, maxLiveWorkers: 2 },
      now: Date.parse("2027-01-01T00:10:00.000Z"),
    });

    const bucketReads = readdirSpy.mock.calls.filter(
      ([target]) => target === bucketPath,
    );
    expect(bucketReads).toHaveLength(1);
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(execFileSyncMock).toHaveBeenCalledWith(
      "ps",
      ["-p", String(process.pid), "-o", "pid=,command="],
      expect.any(Object),
    );
    expect(res.cleaned.map((w) => w.workerId)).toEqual(["stale"]);
    expect(res.remaining.map((w) => w.workerId)).toEqual(["fresh"]);
    expect(res.allowed).toBe(true);
  });

  it("fails closed when the batched process command query throws", () => {
    if (process.platform === "win32") return;
    const ch = path.join(env.channelsRoot, env.pk, "err-ch");
    fs.mkdirSync(ch, { recursive: true });
    fs.writeFileSync(
      path.join(ch, "events.jsonl"),
      JSON.stringify({
        seq: 1,
        ts: "2027-01-01T00:00:00.000Z",
        kind: "spawned",
        by: "main",
        as: "w1",
      }) + "\n",
    );
    writePid(env, "err-ch", "w1", process.pid);
    execFileSyncMock.mockImplementation(() => {
      throw new Error("ps failed");
    });

    const live = scanLiveWorkers({ projectKey: env.pk });
    expect(live).toHaveLength(1);
    expect(live[0].supervisorVerified).toBe(false);
  });
});
