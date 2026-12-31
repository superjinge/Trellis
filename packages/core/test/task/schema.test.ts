import { describe, expect, it } from "vitest";

import {
  KNOWN_TASK_STATUSES,
  TASK_RECORD_FIELD_ORDER,
  TERMINAL_TASK_STATUSES,
  canStartTaskStatus,
  emptyTaskRecord,
  isTerminalTaskStatus,
  taskRecordSchema,
} from "../../src/task/index.js";

describe("emptyTaskRecord", () => {
  it("emits every canonical field in canonical order", () => {
    const record = emptyTaskRecord();
    expect(Object.keys(record)).toEqual([...TASK_RECORD_FIELD_ORDER]);
  });

  it("uses canonical defaults: planning status, P2 priority, today ISO date", () => {
    const record = emptyTaskRecord();
    expect(record.status).toBe("planning");
    expect(record.priority).toBe("P2");
    expect(record.dev_type).toBeNull();
    expect(record.subtasks).toEqual([]);
    expect(record.children).toEqual([]);
    expect(record.relatedFiles).toEqual([]);
    expect(record.meta).toEqual({});
    expect(record.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("shallow-merges overrides on top of defaults", () => {
    const record = emptyTaskRecord({
      id: "demo",
      name: "demo",
      title: "Demo task",
      assignee: "developer",
      package: "core",
    });
    expect(record.id).toBe("demo");
    expect(record.title).toBe("Demo task");
    expect(record.assignee).toBe("developer");
    expect(record.package).toBe("core");
    expect(record.priority).toBe("P2");
  });

  it("copies collection overrides so callers cannot share mutable state", () => {
    const overrides = {
      children: ["child-a"],
      relatedFiles: ["src/demo.ts"],
      subtasks: ["subtask-a"],
      meta: { tracker: "demo", nested: { id: "n1" } },
    };
    const first = emptyTaskRecord(overrides);
    const second = emptyTaskRecord(overrides);

    overrides.children.push("child-b");
    overrides.meta.nested.id = "changed-by-override";
    first.relatedFiles.push("src/changed.ts");
    first.subtasks.push("subtask-b");
    first.meta.tracker = "changed";
    (first.meta.nested as { id: string }).id = "changed-by-first";

    expect(first.children).toEqual(["child-a"]);
    expect(second.relatedFiles).toEqual(["src/demo.ts"]);
    expect(second.subtasks).toEqual(["subtask-a"]);
    expect(second.meta).toEqual({ tracker: "demo", nested: { id: "n1" } });
  });
});

describe("taskRecordSchema", () => {
  it("parses a canonical record", () => {
    const input = emptyTaskRecord({ id: "x", name: "x", title: "X" });
    const parsed = taskRecordSchema.parse(input);
    expect(parsed).toEqual(input);
    expect(parsed).not.toBe(input);
  });

  it("rejects non-object inputs", () => {
    expect(() => taskRecordSchema.parse("nope")).toThrow(/must be a JSON object/);
    expect(() => taskRecordSchema.parse(null)).toThrow();
    expect(() => taskRecordSchema.parse([])).toThrow();
  });

  it("rejects wrong field types", () => {
    expect(() =>
      taskRecordSchema.parse({ ...emptyTaskRecord(), title: 42 }),
    ).toThrow(/task.title must be a string/);
    expect(() =>
      taskRecordSchema.parse({ ...emptyTaskRecord(), children: ["ok", 1] }),
    ).toThrow(/task.children must be an array of strings/);
    expect(() =>
      taskRecordSchema.parse({ ...emptyTaskRecord(), meta: [] }),
    ).toThrow(/task.meta must be a JSON object/);
    expect(() =>
      taskRecordSchema.parse({
        ...emptyTaskRecord(),
        meta: { nested: new Date() },
      }),
    ).toThrow(/task.meta.nested must contain only JSON values/);
  });

  it("rejects records missing canonical fields", () => {
    expect(() =>
      taskRecordSchema.parse({
        ...emptyTaskRecord(),
        meta: undefined,
      }),
    ).toThrow(/task.meta must be a JSON object/);

    const partial = { ...emptyTaskRecord() } as Record<string, unknown>;
    delete partial.base_branch;
    expect(() => taskRecordSchema.parse(partial)).toThrow(
      /task.base_branch is required/,
    );
  });

  it("allows null for nullable string fields", () => {
    const parsed = taskRecordSchema.parse({
      ...emptyTaskRecord(),
      branch: null,
      worktree_path: null,
      parent: null,
    });
    expect(parsed.branch).toBeNull();
    expect(parsed.worktree_path).toBeNull();
    expect(parsed.parent).toBeNull();
  });

  it("safeParse returns success / error discriminated result", () => {
    const ok = taskRecordSchema.safeParse(emptyTaskRecord());
    expect(ok.success).toBe(true);
    const bad = taskRecordSchema.safeParse({ title: 1 });
    expect(bad.success).toBe(false);
    if (!bad.success) {
      expect(bad.error.message).toMatch(/task.id is required/);
    }
  });

  it("drops unknown fields from the structured output (load surface)", () => {
    const parsed = taskRecordSchema.parse({
      ...emptyTaskRecord({ id: "x" }),
      // @ts-expect-error - simulate older/newer on-disk field
      legacy_field: "keep-me-on-disk",
    });
    expect("legacy_field" in parsed).toBe(false);
  });

  it("parses optional workflow slug and rejects invalid workflow values", () => {
    const parsed = taskRecordSchema.parse({
      ...emptyTaskRecord({ id: "w", name: "w", title: "W" }),
      workflow: "review-first",
    });
    expect(parsed.workflow).toBe("review-first");

    expect(() =>
      taskRecordSchema.parse({
        ...emptyTaskRecord({ id: "w", name: "w", title: "W" }),
        workflow: 123,
      }),
    ).toThrow(/task.workflow must be a string/);

    expect(() =>
      taskRecordSchema.parse({
        ...emptyTaskRecord({ id: "w", name: "w", title: "W" }),
        workflow: "../escape",
      }),
    ).toThrow(/task.workflow must match/);
  });

  it("parses optional start_commit SHA or null and rejects invalid values", () => {
    const base = emptyTaskRecord({ id: "s", name: "s", title: "S" });
    expect("start_commit" in taskRecordSchema.parse(base)).toBe(false);

    const withShortSha = taskRecordSchema.parse({
      ...base,
      start_commit: "a1b2c3d",
    });
    expect(withShortSha.start_commit).toBe("a1b2c3d");

    const fullSha = "0123456789abcdef0123456789ABCDEF01234567";
    const withFullSha = taskRecordSchema.parse({
      ...base,
      start_commit: fullSha,
    });
    expect(withFullSha.start_commit).toBe(fullSha);

    const withNull = taskRecordSchema.parse({
      ...base,
      start_commit: null,
    });
    expect(withNull.start_commit).toBeNull();

    expect(() =>
      taskRecordSchema.parse({ ...base, start_commit: 1234567 }),
    ).toThrow(/task\.start_commit must be a string or null/);

    for (const invalid of ["", "abc123", "g".repeat(7), "a".repeat(41), "not-hex!"]) {
      expect(() =>
        taskRecordSchema.parse({ ...base, start_commit: invalid }),
      ).toThrow(/task\.start_commit must be a 7-40 character hex SHA/);
    }
  });

  it("keeps accepting custom and legacy status strings", () => {
    const parsed = taskRecordSchema.parse({
      ...emptyTaskRecord({ id: "legacy", name: "legacy", title: "Legacy" }),
      status: "custom_legacy_state",
    });
    expect(parsed.status).toBe("custom_legacy_state");
  });
});

describe("task status helpers", () => {
  it("exports canonical known and terminal status sets", () => {
    expect(KNOWN_TASK_STATUSES).toEqual([
      "planning",
      "in_progress",
      "review",
      "completed",
      "done",
      "blocked",
      "failed",
    ]);
    expect([...TERMINAL_TASK_STATUSES].sort()).toEqual(["completed", "done"]);
  });

  it("classifies terminal task statuses with trim + case normalization", () => {
    expect(isTerminalTaskStatus("completed")).toBe(true);
    expect(isTerminalTaskStatus("done")).toBe(true);
    expect(isTerminalTaskStatus("  DONE \n")).toBe(true);
    expect(isTerminalTaskStatus("Completed")).toBe(true);
    expect(isTerminalTaskStatus("planning")).toBe(false);
    expect(isTerminalTaskStatus("in_progress")).toBe(false);
    expect(isTerminalTaskStatus("archived")).toBe(false);
    expect(isTerminalTaskStatus(null)).toBe(false);
    expect(isTerminalTaskStatus(undefined)).toBe(false);
  });

  it("checks whether a task status can be started", () => {
    expect(canStartTaskStatus("planning")).toBe(true);
    expect(canStartTaskStatus("in_progress")).toBe(true);
    expect(canStartTaskStatus("review")).toBe(true);
    expect(canStartTaskStatus("blocked")).toBe(true);
    expect(canStartTaskStatus("failed")).toBe(true);
    expect(canStartTaskStatus("custom_status")).toBe(true);
    expect(canStartTaskStatus(null)).toBe(true);
    expect(canStartTaskStatus("completed")).toBe(false);
    expect(canStartTaskStatus("  Done ")).toBe(false);
    expect(canStartTaskStatus("archived")).toBe(false);
    expect(canStartTaskStatus("  ARCHIVED ")).toBe(false);
    expect(canStartTaskStatus("planning", true)).toBe(false);
  });
});
