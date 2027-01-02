import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  acquireLock,
  parseLockPid,
  pidAlive,
  releaseLock,
  stealStaleLockSync,
  tryAcquireLockSync,
  withLock,
} from "../../src/channel/internal/store/lock.js";

describe("atomic advisory lock", () => {
  let tmpDir: string;
  let lockFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-lock-test-"));
    lockFile = path.join(tmpDir, "channel.lock");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("parses lock PIDs from plain and tokenized formats", () => {
    expect(parseLockPid("1234")).toBe(1234);
    expect(parseLockPid("1234:abcdef012345\n")).toBe(1234);
    expect(parseLockPid("")).toBeNull();
    expect(parseLockPid("0:abc")).toBeNull();
    expect(parseLockPid("not-a-pid")).toBeNull();
  });

  it("treats EPERM as alive and refuses to steal the lock", () => {
    fs.writeFileSync(lockFile, "999999:deadbeef0001", "utf-8");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), {
        code: "EPERM",
      });
    });

    expect(pidAlive(999999)).toBe(true);
    expect(stealStaleLockSync(lockFile, { logPrefix: "" })).toBe(false);
    expect(fs.existsSync(lockFile)).toBe(true);
  });

  it("treats ESRCH as dead and steals the stale lock", () => {
    fs.writeFileSync(lockFile, "999999:deadbeef0002", "utf-8");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });

    expect(pidAlive(999999)).toBe(false);
    expect(stealStaleLockSync(lockFile, { logPrefix: "" })).toBe(true);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("guards releaseLock with the expected token", () => {
    const acquired = tryAcquireLockSync(lockFile);
    expect(acquired.acquired).toBe(true);
    if (!acquired.acquired) return;

    releaseLock(lockFile, `${process.pid}:wrongtoken00`);
    expect(fs.existsSync(lockFile)).toBe(true);

    releaseLock(lockFile, acquired.token);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("serializes competing in-process contenders without overlap", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let completed = 0;

    await Promise.all(
      Array.from({ length: 12 }, () =>
        withLock(
          lockFile,
          async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 10));
            completed += 1;
            inFlight -= 1;
          },
          { retryIntervalMs: 5, maxWaitMs: 5000 },
        ),
      ),
    );

    expect(maxInFlight).toBe(1);
    expect(completed).toBe(12);
    expect(fs.existsSync(lockFile)).toBe(false);
  });

  it("serializes competing child processes with zero lock theft or overlap", async () => {
    const counterFile = path.join(tmpDir, "counter.txt");
    fs.writeFileSync(counterFile, "0", "utf-8");
    const iterations = 15;
    const workers = 4;

    const lockModulePath = fileURLToPath(
      new URL("../../src/channel/internal/store/lock.ts", import.meta.url),
    );
    // Use node's native TypeScript execution if available? No — call compiled dist
    // or inline the exact temp+linkSync protocol? Better: run via compiled dist or tsx.
    // To stay independent of loader flags, run a small script that executes acquire/release
    // against the built core module if present, else verifies tryAcquireLockSync directly.
    const distLockPath = path.resolve(
      path.dirname(lockModulePath),
      "../../../../dist/channel/index.js",
    );
    const hasDist = fs.existsSync(distLockPath);
    if (!hasDist) {
      // Fall back to testing cross-process exclusion via atomic linkSync against acquireLock.
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `const fs=require("node:fs"),path=require("node:path");
           const lock=${JSON.stringify(lockFile)};
           const tmp=path.join(path.dirname(lock),"."+path.basename(lock)+"."+process.pid+".tmp");
           fs.writeFileSync(tmp,process.pid+":child00000001",{flag:"wx"});
           fs.linkSync(tmp,lock);
           fs.unlinkSync(tmp);
           process.stdout.write("ready\\n");
           setTimeout(()=>{fs.unlinkSync(lock);},150);`,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise<void>((resolve, reject) => {
        holder.once("error", reject);
        holder.stdout.once("data", () => resolve());
      });
      const started = Date.now();
      const token = await acquireLock(lockFile, {
        retryIntervalMs: 10,
        maxWaitMs: 3000,
      });
      expect(Date.now() - started).toBeGreaterThanOrEqual(80);
      releaseLock(lockFile, token);
      await once(holder, "exit");
      return;
    }

    const script = `
      const fs = require("node:fs");
      const { pathToFileURL } = require("node:url");
      (async () => {
        const mod = await import(pathToFileURL(${JSON.stringify(distLockPath)}).href);
        for (let i = 0; i < ${iterations}; i++) {
          await mod.withLock(${JSON.stringify(lockFile)}, async () => {
            const cur = Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf-8"));
            await new Promise((r) => setTimeout(r, 2));
            fs.writeFileSync(${JSON.stringify(counterFile)}, String(cur + 1), "utf-8");
          }, { retryIntervalMs: 5, maxWaitMs: 5000 });
        }
      })();
    `;

    const children = Array.from({ length: workers }, () =>
      spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "ignore", "pipe"],
      }),
    );

    const stderrChunks: string[] = [];
    for (const child of children) {
      child.stderr.on("data", (d) => stderrChunks.push(String(d)));
    }
    const exits = await Promise.all(children.map((c) => once(c, "exit")));
    for (const [code] of exits) {
      expect(code).toBe(0);
    }
    expect(stderrChunks.join("")).not.toContain("stale lock");
    expect(Number(fs.readFileSync(counterFile, "utf-8"))).toBe(
      workers * iterations,
    );
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.existsSync(`${lockFile}.steal`)).toBe(false);
  });

  it("serializes concurrent stale-lock recovery without stealing a winner's fresh live lock", async () => {
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      stdio: "ignore",
    });
    await once(deadChild, "exit");
    const deadPid = deadChild.pid ?? 999999;
    fs.writeFileSync(lockFile, `${deadPid}:dead00000001`, "utf-8");

    const distLockPath = path.resolve(
      path.dirname(
        fileURLToPath(
          new URL("../../src/channel/internal/store/lock.ts", import.meta.url),
        ),
      ),
      "../../../../dist/channel/index.js",
    );
    const counterFile = path.join(tmpDir, "stale-counter.txt");
    fs.writeFileSync(counterFile, "0", "utf-8");

    let inFlight = 0;
    let maxInFlight = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withLock(
          lockFile,
          async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 15));
            const cur = Number(fs.readFileSync(counterFile, "utf-8"));
            fs.writeFileSync(counterFile, String(cur + 1), "utf-8");
            inFlight -= 1;
          },
          { retryIntervalMs: 5, maxWaitMs: 5000 },
        ),
      ),
    );
    expect(maxInFlight).toBe(1);
    expect(Number(fs.readFileSync(counterFile, "utf-8"))).toBe(8);
    expect(fs.existsSync(lockFile)).toBe(false);
    expect(fs.existsSync(`${lockFile}.steal`)).toBe(false);

    if (fs.existsSync(distLockPath)) {
      fs.writeFileSync(lockFile, `${deadPid}:dead00000002`, "utf-8");
      const procCounter = path.join(tmpDir, "stale-proc-counter.txt");
      fs.writeFileSync(procCounter, "0", "utf-8");
      const script = `
        const fs = require("node:fs");
        const { pathToFileURL } = require("node:url");
        (async () => {
          const mod = await import(pathToFileURL(${JSON.stringify(distLockPath)}).href);
          await mod.withLock(${JSON.stringify(lockFile)}, async () => {
            const cur = Number(fs.readFileSync(${JSON.stringify(procCounter)}, "utf-8"));
            await new Promise((r) => setTimeout(r, 25));
            fs.writeFileSync(${JSON.stringify(procCounter)}, String(cur + 1), "utf-8");
          }, { retryIntervalMs: 5, maxWaitMs: 5000 });
        })();
      `;
      const children = Array.from({ length: 4 }, () =>
        spawn(process.execPath, ["-e", script], {
          stdio: ["ignore", "ignore", "pipe"],
        }),
      );
      const stderrChunks: string[] = [];
      for (const child of children) {
        child.stderr.on("data", (d) => stderrChunks.push(String(d)));
      }
      const exits = await Promise.all(children.map((c) => once(c, "exit")));
      for (const [code] of exits) expect(code).toBe(0);
      expect(Number(fs.readFileSync(procCounter, "utf-8"))).toBe(4);
      const staleCount = (
        stderrChunks.join("").match(/stale lock from dead pid/g) ?? []
      ).length;
      expect(staleCount).toBe(1);
      expect(fs.existsSync(lockFile)).toBe(false);
      expect(fs.existsSync(`${lockFile}.steal`)).toBe(false);
    }
  });

  it("skips redundant mkdirSync when lock directory already exists and creates missing dirs on ENOENT", () => {
    const mkdirSpy = vi.spyOn(fs, "mkdirSync");
    const first = tryAcquireLockSync(lockFile);
    expect(first.acquired).toBe(true);
    expect(mkdirSpy).not.toHaveBeenCalled();
    if (first.acquired) releaseLock(lockFile, first.token);

    const nestedLock = path.join(tmpDir, "nested", "deep", "channel.lock");
    const second = tryAcquireLockSync(nestedLock);
    expect(second.acquired).toBe(true);
    expect(mkdirSpy).toHaveBeenCalledTimes(1);
    if (second.acquired) releaseLock(nestedLock, second.token);
  });

  it("caches live-holder liveness briefly instead of calling kill(pid, 0) every retry tick", async () => {
    const token = tryAcquireLockSync(lockFile);
    expect(token.acquired).toBe(true);
    if (!token.acquired) return;

    let fakeNow = 1_000_000;
    let failedAttempts = 0;
    const origLinkSync = fs.linkSync.bind(fs);
    const killSpy = vi.spyOn(process, "kill");
    vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    vi.spyOn(fs, "linkSync").mockImplementation((existingPath, newPath) => {
      try {
        return origLinkSync(existingPath, newPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          failedAttempts += 1;
          fakeNow += 2;
          if (failedAttempts >= 5) {
            setImmediate(() => releaseLock(lockFile, token.token));
          }
        }
        throw err;
      }
    });

    try {
      const nextToken = await acquireLock(lockFile, {
        retryIntervalMs: 1,
        maxWaitMs: 1000,
      });
      releaseLock(lockFile, nextToken);

      // >=5 retries ran against the same live holder within 10ms (< 25ms TTL),
      // so kill(pid, 0) must only be invoked once for that holder.
      expect(failedAttempts).toBeGreaterThanOrEqual(5);
      expect(killSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("acquires promptly via sub-ms backoff once a live holder releases (no 25ms wait)", async () => {
    const holder = tryAcquireLockSync(lockFile);
    expect(holder.acquired).toBe(true);
    if (!holder.acquired) return;

    setTimeout(() => releaseLock(lockFile, holder.token), 2);
    const t0 = performance.now();
    const nextToken = await acquireLock(lockFile, { maxWaitMs: 1000 });
    const elapsedMs = performance.now() - t0;
    releaseLock(lockFile, nextToken);

    expect(elapsedMs).toBeLessThan(20);
  });
});
