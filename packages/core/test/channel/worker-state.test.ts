import { describe, expect, it } from "vitest";

import {
  matchesInboxPolicy,
  reduceWorkerRegistry,
  isTerminalLifecycle,
  type ChannelEvent,
} from "../../src/channel/index.js";

let nextSeq = 1;
function ev(kind: string, extra: Record<string, unknown> = {}): ChannelEvent {
  const seq = nextSeq++;
  return {
    seq,
    ts: `2026-05-14T00:00:${String(seq).padStart(2, "0")}.000Z`,
    kind,
    by: "main",
    ...extra,
  } as ChannelEvent;
}

function reset(): void {
  nextSeq = 1;
}

describe("reduceWorkerRegistry", () => {
  it("projects a spawned worker as running, non-terminal, idle", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("create", { by: "main" }),
      ev("spawned", { by: "main", as: "w1", provider: "claude" }),
    ]);
    expect(reg.workers).toHaveLength(1);
    const w = reg.workers[0];
    expect(w.workerId).toBe("w1");
    expect(w.lifecycle).toBe("running");
    expect(w.terminal).toBe(false);
    expect(w.activity).toBe("idle");
    expect(w.provider).toBe("claude");
    expect(w.inboxPolicy).toBe("explicitOnly");
    expect(w.startedBy).toBe("main");
  });

  it("defaults legacy spawned without inboxPolicy to explicitOnly", () => {
    reset();
    const reg = reduceWorkerRegistry([ev("spawned", { as: "w1" })]);
    expect(reg.workers[0].inboxPolicy).toBe("explicitOnly");
  });

  it("honors spawned.inboxPolicy", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w1", inboxPolicy: "broadcastAndExplicit" }),
    ]);
    expect(reg.workers[0].inboxPolicy).toBe("broadcastAndExplicit");
  });

  it("clears terminal diagnostics when a worker name is spawned again", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w", provider: "codex" }),
      ev("killed", {
        by: "supervisor:w",
        reason: "crash",
        signal: "SIGKILL",
      }),
      ev("spawned", { as: "w", provider: "codex" }),
    ]);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "running",
      terminal: false,
      activity: "idle",
    });
    expect(reg.workers[0].reason).toBeUndefined();
    expect(reg.workers[0].signal).toBeUndefined();
    expect(reg.workers[0].error).toBeUndefined();
  });

  it("treats adapter done / error as turn-level events, not worker termination", () => {
    reset();
    expect(
      reduceWorkerRegistry([ev("spawned", { as: "w" }), ev("done", { by: "w" })])
        .workers[0],
    ).toMatchObject({ lifecycle: "running", terminal: false, activity: "idle" });

    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("error", { by: "w", message: "boom" }),
      ]).workers[0],
    ).toMatchObject({
      lifecycle: "running",
      terminal: false,
      activity: "idle",
      error: "boom",
    });
  });

  it("transitions to terminal on synthesized exit events / killed", () => {
    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("done", { by: "w", synthesized: true, exit_code: 0 }),
      ]).workers[0],
    ).toMatchObject({ lifecycle: "done", terminal: true });

    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("error", { by: "w", message: "boom", synthesized: true }),
      ]).workers[0],
    ).toMatchObject({ lifecycle: "error", terminal: true, error: "boom" });

    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("error", { by: "supervisor:w", message: "spawn failed" }),
      ]).workers[0],
    ).toMatchObject({ lifecycle: "error", terminal: true, error: "spawn failed" });

    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }),
      ]).workers[0],
    ).toMatchObject({ lifecycle: "killed", terminal: true });

    reset();
    expect(
      reduceWorkerRegistry([
        ev("spawned", { as: "w" }),
        ev("killed", { by: "supervisor:w", reason: "crash" }),
      ]).workers[0],
    ).toMatchObject({ lifecycle: "crashed", terminal: true });
  });

  it("tracks turn activity separately from lifecycle", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("message", { by: "main", to: "w", text: "go" }),
      ev("turn_started", { by: "w", worker: "w", inputSeq: 2, turnId: "t1" }),
    ]);
    expect(reg.workers[0]).toMatchObject({
      lifecycle: "running",
      activity: "mid-turn",
      activeTurnId: "t1",
    });

    reset();
    const reg2 = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t1" }),
      ev("turn_finished", { by: "w", worker: "w", turnId: "t1" }),
    ]);
    expect(reg2.workers[0].activity).toBe("idle");
    expect(reg2.workers[0].activeTurnId).toBeUndefined();
  });

  it("interrupted aborts the active turn", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t1" }),
      ev("interrupted", {
        by: "main",
        worker: "w",
        method: "provider",
        outcome: "interrupted",
      }),
    ]);
    expect(reg.workers[0].activity).toBe("idle");
    expect(reg.workers[0].activeTurnId).toBeUndefined();
  });

  it("derives pendingMessageCount from durable events only", () => {
    reset();
    // explicitOnly worker, two targeted messages, one broadcast.
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("message", { by: "main", to: "w", text: "a" }),
      ev("message", { by: "main", text: "broadcast" }),
      ev("message", { by: "main", to: "w", text: "b" }),
    ]);
    expect(reg.workers[0].pendingMessageCount).toBe(2);
  });

  it("turn_started.inputSeq marks messages as consumed", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("message", { by: "main", to: "w", text: "a" }), // seq 2
      ev("turn_started", { by: "w", worker: "w", inputSeq: 2 }), // seq 3
      ev("message", { by: "main", to: "w", text: "b" }), // seq 4
    ]);
    // seq 2 consumed by turn_started.inputSeq=2; only seq 4 remains pending.
    expect(reg.workers[0].pendingMessageCount).toBe(1);
  });

  it("broadcastAndExplicit counts broadcast messages as pending", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w", inboxPolicy: "broadcastAndExplicit" }),
      ev("message", { by: "main", text: "broadcast" }),
      ev("message", { by: "main", to: "w", text: "explicit" }),
    ]);
    expect(reg.workers[0].pendingMessageCount).toBe(2);
  });

  it("terminal workers have pendingMessageCount 0", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("message", { by: "main", to: "w", text: "a" }),
      ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }),
    ]);
    expect(reg.workers[0].pendingMessageCount).toBe(0);
  });

  it("creates a worker entry from a pre-spawn supervisor error", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("create", { by: "main" }),
      ev("error", { by: "supervisor:w", message: "spawn failed" }),
    ]);
    expect(reg.workers).toHaveLength(1);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "error",
      terminal: true,
    });
  });

  it("does not create phantom workers from plain by aliases", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("create", { by: "main" }),
      ev("message", { by: "main", text: "hi" }),
    ]);
    expect(reg.workers).toHaveLength(0);
  });

  it("sets idleSince on spawn and clears it mid-turn", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w", provider: "claude" }), // seq 1
    ]);
    expect(reg.workers[0].idleSince).toBe(
      "2026-05-14T00:00:01.000Z",
    );
    expect(reg.workers[0].activity).toBe("idle");

    reset();
    const reg2 = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t" }), // seq 2
    ]);
    expect(reg2.workers[0].activity).toBe("mid-turn");
    expect(reg2.workers[0].idleSince).toBeUndefined();
  });

  it("turn_finished and interrupted reset idleSince to event ts", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t" }), // seq 2
      ev("turn_finished", { by: "w", worker: "w", turnId: "t" }), // seq 3
    ]);
    expect(reg.workers[0].idleSince).toBe("2026-05-14T00:00:03.000Z");

    reset();
    const reg2 = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t" }), // seq 2
      ev("interrupted", {
        by: "main",
        worker: "w",
        method: "provider",
        outcome: "interrupted",
      }), // seq 3
    ]);
    expect(reg2.workers[0].idleSince).toBe("2026-05-14T00:00:03.000Z");
  });

  it("clears idleSince on terminal events", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }),
    ]);
    expect(reg.workers[0].terminal).toBe(true);
    expect(reg.workers[0].idleSince).toBeUndefined();

    reset();
    const reg2 = reduceWorkerRegistry([
      ev("spawned", { as: "w" }),
      ev("done", { by: "w", synthesized: true, exit_code: 0 }),
    ]);
    expect(reg2.workers[0].terminal).toBe(true);
    expect(reg2.workers[0].idleSince).toBeUndefined();
  });

  it("respawn after termination reseeds idleSince from the new spawn", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }), // seq 2
      ev("spawned", { as: "w" }), // seq 3
    ]);
    expect(reg.workers[0].terminal).toBe(false);
    expect(reg.workers[0].idleSince).toBe("2026-05-14T00:00:03.000Z");
  });

  it("tracks lastSeq per worker", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("message", { by: "main", to: "w", text: "a" }), // seq 2 (not a worker event)
      ev("turn_started", { by: "w", worker: "w", inputSeq: 2 }), // seq 3
    ]);
    expect(reg.workers[0].lastSeq).toBe(3);
  });

  it("absorbs late non-spawned events after reaching a terminal lifecycle", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }), // seq 2
      ev("turn_started", { by: "w", worker: "w", inputSeq: 2, turnId: "late" }), // seq 3
      ev("turn_finished", { by: "w", worker: "w", turnId: "late" }), // seq 4
      ev("interrupted", {
        by: "main",
        worker: "w",
        method: "stdin",
        outcome: "interrupted",
      }), // seq 5
      ev("done", { by: "w" }), // seq 6
    ]);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "killed",
      terminal: true,
      activity: "idle",
      lastSeq: 2,
      updatedAt: "2026-05-14T00:00:02.000Z",
    });
    expect(reg.workers[0].activeTurnId).toBeUndefined();
    expect(reg.workers[0].idleSince).toBeUndefined();
  });

  it("allows killed(crash) to refine a prior supervisor error while preserving error message", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("error", { by: "supervisor:w", message: "boom" }), // seq 2
      ev("killed", {
        by: "supervisor:w",
        reason: "crash",
        signal: "SIGTERM",
      }), // seq 3
    ]);
    expect(reg.workers[0]).toMatchObject({
      workerId: "w",
      lifecycle: "crashed",
      terminal: true,
      reason: "crash",
      signal: "SIGTERM",
      error: "boom",
      lastSeq: 3,
    });
  });

  it("resets consumedInputSeq on respawn while keeping fresh pre-spawn backlog pending", () => {
    reset();
    const fresh = reduceWorkerRegistry([
      ev("message", { by: "main", to: "w", text: "pre-spawn" }), // seq 1
      ev("spawned", { as: "w" }), // seq 2
    ]);
    expect(fresh.workers[0].pendingMessageCount).toBe(1);

    reset();
    const respawned = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("message", { by: "main", to: "w", text: "old-life" }), // seq 2
      ev("killed", { by: "cli:kill", worker: "w", reason: "explicit-kill" }), // seq 3
      ev("spawned", { as: "w" }), // seq 4
      ev("message", { by: "main", to: "w", text: "new-life" }), // seq 5
    ]);
    expect(respawned.workers[0].pendingMessageCount).toBe(1);
  });

  it("keeps worker mid-turn for non-aborting interrupt outcomes and idles for aborting or omitted outcomes", () => {
    for (const outcome of ["failed", "unsupported", "queued"]) {
      reset();
      const reg = reduceWorkerRegistry([
        ev("spawned", { as: "w" }), // seq 1
        ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t1" }), // seq 2
        ev("interrupted", {
          by: "main",
          worker: "w",
          method: "provider",
          outcome,
        }), // seq 3
      ]);
      expect(reg.workers[0]).toMatchObject({
        activity: "mid-turn",
        activeTurnId: "t1",
      });
      expect(reg.workers[0].idleSince).toBeUndefined();
    }

    for (const extra of [{ outcome: "interrupted" }, {}]) {
      reset();
      const reg = reduceWorkerRegistry([
        ev("spawned", { as: "w" }), // seq 1
        ev("turn_started", { by: "w", worker: "w", inputSeq: 0, turnId: "t1" }), // seq 2
        ev("interrupted", {
          by: "main",
          worker: "w",
          method: "provider",
          ...extra,
        }), // seq 3
      ]);
      expect(reg.workers[0].activity).toBe("idle");
      expect(reg.workers[0].activeTurnId).toBeUndefined();
      expect(reg.workers[0].idleSince).toBe("2026-05-14T00:00:03.000Z");
    }
  });

  it("ignores stale turnId done/error/turn_finished/interrupted for an active newer turn", () => {
    reset();
    const reg = reduceWorkerRegistry([
      ev("spawned", { as: "w" }), // seq 1
      ev("turn_started", { by: "w", worker: "w", inputSeq: 1, turnId: "t1" }), // seq 2
      ev("turn_finished", {
        by: "w",
        worker: "w",
        turnId: "t1",
        outcome: "aborted",
      }), // seq 3
      ev("turn_started", { by: "w", worker: "w", inputSeq: 2, turnId: "t2" }), // seq 4
      ev("done", { by: "w", turnId: "t1" }), // seq 5
      ev("error", { by: "w", turnId: "t1", message: "late-t1-err" }), // seq 6
      ev("turn_finished", { by: "w", worker: "w", turnId: "t1" }), // seq 7
      ev("interrupted", {
        by: "main",
        worker: "w",
        turnId: "t1",
        method: "stdin",
        outcome: "interrupted",
      }), // seq 8
    ]);
    expect(reg.workers[0]).toMatchObject({
      lifecycle: "running",
      terminal: false,
      activity: "mid-turn",
      activeTurnId: "t2",
    });
    expect(reg.workers[0].idleSince).toBeUndefined();
    expect(reg.workers[0].error).toBeUndefined();
  });
});

describe("isTerminalLifecycle", () => {
  it("classifies lifecycles", () => {
    expect(isTerminalLifecycle("running")).toBe(false);
    expect(isTerminalLifecycle("starting")).toBe(false);
    expect(isTerminalLifecycle("done")).toBe(true);
    expect(isTerminalLifecycle("error")).toBe(true);
    expect(isTerminalLifecycle("killed")).toBe(true);
    expect(isTerminalLifecycle("crashed")).toBe(true);
  });
});

describe("matchesInboxPolicy", () => {
  const msg = (extra: Record<string, unknown>): ChannelEvent =>
    ({ seq: 1, ts: "t", kind: "message", by: "main", ...extra }) as ChannelEvent;

  it("explicitOnly delivers only targeted messages", () => {
    expect(matchesInboxPolicy(msg({ to: "w" }), "w", "explicitOnly")).toBe(true);
    expect(matchesInboxPolicy(msg({ to: ["a", "w"] }), "w", "explicitOnly")).toBe(
      true,
    );
    expect(matchesInboxPolicy(msg({}), "w", "explicitOnly")).toBe(false);
    expect(matchesInboxPolicy(msg({ to: "other" }), "w", "explicitOnly")).toBe(
      false,
    );
  });

  it("broadcastAndExplicit also delivers broadcasts", () => {
    expect(matchesInboxPolicy(msg({}), "w", "broadcastAndExplicit")).toBe(true);
    expect(matchesInboxPolicy(msg({ to: "w" }), "w", "broadcastAndExplicit")).toBe(
      true,
    );
    expect(
      matchesInboxPolicy(msg({ to: "other" }), "w", "broadcastAndExplicit"),
    ).toBe(false);
  });

  it("a worker never consumes its own messages", () => {
    expect(
      matchesInboxPolicy(
        msg({ by: "w", to: "w" }),
        "w",
        "broadcastAndExplicit",
      ),
    ).toBe(false);
  });

  it("ignores non-message events", () => {
    expect(
      matchesInboxPolicy(
        { seq: 1, ts: "t", kind: "progress", by: "w" } as ChannelEvent,
        "w",
        "broadcastAndExplicit",
      ),
    ).toBe(false);
  });
});

describe("reduceWorkerRegistry pendingMessageCount parity and scaling", () => {
  function legacyPendingCounts(
    events: ChannelEvent[],
    workers: { workerId: string; inboxPolicy: "explicitOnly" | "broadcastAndExplicit"; terminal: boolean; consumedInputSeq: number }[],
  ): Map<string, number> {
    const out = new Map<string, number>();
    for (const w of workers) {
      if (w.terminal) {
        out.set(w.workerId, 0);
        continue;
      }
      let pending = 0;
      for (const ev of events) {
        if (ev.seq <= w.consumedInputSeq) continue;
        if (matchesInboxPolicy(ev, w.workerId, w.inboxPolicy)) pending++;
      }
      out.set(w.workerId, pending);
    }
    return out;
  }

  it("matches legacy nested-loop oracle across duplicates, empty to, self-broadcasts, unsorted seq, and respawns", () => {
    const events = [
      { seq: 5, ts: "t5", kind: "message", by: "main", to: ["w1", "w1", "w2"] },
      { seq: 2, ts: "t2", kind: "spawned", by: "main", as: "w1", inboxPolicy: "broadcastAndExplicit" },
      { seq: 1, ts: "t1", kind: "message", by: "w1", text: "self-broadcast" },
      { seq: 3, ts: "t3", kind: "message", by: "main", to: [], text: "empty-array-broadcast" },
      { seq: 4, ts: "t4", kind: "message", by: "main", to: "", text: "empty-string-target" },
      { seq: 6, ts: "t6", kind: "message", by: "main", to: [123 as unknown as string], text: "non-string" },
      { seq: 7, ts: "t7", kind: "spawned", by: "main", as: "w2", inboxPolicy: "explicitOnly" },
      { seq: 8, ts: "t8", kind: "message", by: "w2", to: ["w1", "w2", "w3", "w4", "w1", "w5"] },
      { seq: 9, ts: "t9", kind: "turn_started", by: "w1", worker: "w1", inputSeq: 3 },
      { seq: 10, ts: "t10", kind: "spawned", by: "main", as: "w3", inboxPolicy: "broadcastAndExplicit" },
      { seq: 11, ts: "t11", kind: "message", by: "main", text: "late-broadcast" },
      { seq: 12, ts: "t12", kind: "killed", by: "cli:kill", worker: "w3", reason: "explicit-kill" },
      { seq: 13, ts: "t13", kind: "message", by: "main", to: "w3", text: "after-kill" },
      { seq: 14, ts: "t14", kind: "message", by: "main", to: "w1", text: "new-w1" },
      { seq: 15, ts: "t15", kind: "spawned", by: "main", as: "w4", inboxPolicy: "explicitOnly" },
      { seq: 16, ts: "t16", kind: "spawned", by: "main", as: "w4", inboxPolicy: "explicitOnly" },
    ] as ChannelEvent[];

    const reg = reduceWorkerRegistry(events);
    const oracle = legacyPendingCounts(events, [
      { workerId: "w1", inboxPolicy: "broadcastAndExplicit", terminal: false, consumedInputSeq: 3 },
      { workerId: "w2", inboxPolicy: "explicitOnly", terminal: false, consumedInputSeq: 0 },
      { workerId: "w3", inboxPolicy: "broadcastAndExplicit", terminal: true, consumedInputSeq: 0 },
      { workerId: "w4", inboxPolicy: "explicitOnly", terminal: false, consumedInputSeq: 15 },
    ]);

    for (const w of reg.workers) {
      expect(w.pendingMessageCount).toBe(oracle.get(w.workerId));
    }
  });

  it("handles 50k events across 32 workers with exact counts", () => {
    const workers = 32;
    const events: ChannelEvent[] = [];
    for (let i = 0; i < workers; i++) {
      events.push({
        seq: events.length + 1,
        ts: "2027-01-01T00:00:00.000Z",
        kind: "spawned",
        by: "main",
        as: `w${i}`,
        inboxPolicy: i % 2 === 0 ? "broadcastAndExplicit" : "explicitOnly",
      } as ChannelEvent);
    }
    while (events.length < 50000) {
      const seq = events.length + 1;
      const mode = seq % 3;
      if (mode === 0) {
        events.push({
          seq,
          ts: "2027-01-01T00:00:01.000Z",
          kind: "message",
          by: seq % 6 === 0 ? `w${seq % workers}` : "main",
          text: "bc",
        } as ChannelEvent);
      } else if (mode === 1) {
        events.push({
          seq,
          ts: "2027-01-01T00:00:01.000Z",
          kind: "message",
          by: "main",
          to: `w${seq % workers}`,
          text: "dm",
        } as ChannelEvent);
      } else {
        events.push({
          seq,
          ts: "2027-01-01T00:00:01.000Z",
          kind: "message",
          by: "main",
          to: [`w${seq % workers}`, `w${(seq + 1) % workers}`],
          text: "group",
        } as ChannelEvent);
      }
    }

    const reg = reduceWorkerRegistry(events);
    expect(reg.workers).toHaveLength(workers);

    const oracle = legacyPendingCounts(
      events,
      reg.workers.map((w) => ({
        workerId: w.workerId,
        inboxPolicy: w.inboxPolicy,
        terminal: w.terminal,
        consumedInputSeq: 0,
      })),
    );
    for (const w of reg.workers) {
      expect(w.pendingMessageCount).toBe(oracle.get(w.workerId));
    }
  });
});
