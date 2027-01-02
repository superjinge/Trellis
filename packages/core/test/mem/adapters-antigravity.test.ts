import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  antigravityExtractDialogue,
  antigravityListSessions,
  antigravitySearch,
  collectAntigravityTurnsAndEvents,
} from "../../src/mem/adapters/antigravity.js";
import type { MemWarning } from "../../src/mem/types.js";
import { findPythonForSqlite, runPythonScript } from "./sqlite-fixture.js";

const SQLITE_PY = findPythonForSqlite();

describe("antigravity mem adapter", () => {
  let tmpRoot: string;
  let brainDir: string;
  let projectDir: string;
  let prevBrainEnv: string | undefined;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-mem-agy-"));
    brainDir = path.join(tmpRoot, "brain");
    projectDir = path.join(tmpRoot, "repo");
    fs.mkdirSync(path.join(projectDir, ".trellis"), { recursive: true });
    prevBrainEnv = process.env.ANTIGRAVITY_BRAIN_DIR;
    process.env.ANTIGRAVITY_BRAIN_DIR = brainDir;
  });

  afterEach(() => {
    if (prevBrainEnv === undefined) {
      delete process.env.ANTIGRAVITY_BRAIN_DIR;
    } else {
      process.env.ANTIGRAVITY_BRAIN_DIR = prevBrainEnv;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writeTranscript(convId: string, entries: object[]): string {
    const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const filePath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(
      filePath,
      entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
      "utf-8",
    );
    return filePath;
  }

  it("discovers sessions, infers project cwd, strips USER_REQUEST tags, and extracts task events", () => {
    const targetFile = path.join(projectDir, "src", "app.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, "export const x = 1;\n");

    writeTranscript("conv-agy-1", [
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        status: "DONE",
        created_at: "2026-11-25T09:00:00Z",
        content:
          "<USER_REQUEST>\nImplement Antigravity hooks support\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-11-25T17:00:00+08:00.\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-25T09:01:00Z",
        thinking: "internal reasoning should not leak into dialogue",
        tool_calls: [
          {
            name: "read_file",
            args: { Path: JSON.stringify(targetFile) },
          },
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify(
                'python3 ./.trellis/scripts/task.py create "Antigravity hooks" --slug agy-hooks',
              ),
            },
          },
        ],
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-25T09:02:00Z",
        content: "Created task and drafted hooks.json for Antigravity.",
      },
    ]);

    const sessions = antigravityListSessions({ cwd: projectDir });
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    if (!session) throw new Error("expected a session");
    expect(session.platform).toBe("antigravity");
    expect(session.id).toBe("conv-agy-1");
    expect(session.title).toBe("Implement Antigravity hooks support");
    expect(session.cwd).toBe(path.resolve(projectDir));
    expect(session.created).toBe("2026-11-25T09:00:00Z");
    expect(session.updated).toBe("2026-11-25T09:02:00Z");

    const { turns, events } = collectAntigravityTurnsAndEvents(session);
    expect(turns).toEqual([
      { role: "user", text: "Implement Antigravity hooks support" },
      {
        role: "assistant",
        text: "Created task and drafted hooks.json for Antigravity.",
      },
    ]);
    expect(events).toHaveLength(1);
    expect(events[0]?.action).toBe("create");

    const hit = antigravitySearch(session, "hooks.json");
    expect(hit.count).toBeGreaterThan(0);
    expect(antigravityExtractDialogue(session)).toHaveLength(2);
  });

  it("filters out sessions belonging to other projects", () => {
    const otherRepo = path.join(tmpRoot, "other-repo");
    fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });
    writeTranscript("conv-other", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-11-25T09:00:00Z",
        cwd: otherRepo,
        content: "<USER_REQUEST>\nOther repo work\n</USER_REQUEST>",
      },
    ]);

    expect(antigravityListSessions({ cwd: projectDir })).toHaveLength(0);
    expect(antigravityListSessions({})).toHaveLength(1);
  });

  it("uses majority vote for inferred cwd and preserves literal </USER_REQUEST> inside user text", () => {
    const refRepo = path.join(tmpRoot, "ref-repo");
    fs.mkdirSync(path.join(refRepo, ".git"), { recursive: true });
    const refFile = path.join(refRepo, "README.md");
    const mainFile1 = path.join(projectDir, "src", "a.ts");
    const mainFile2 = path.join(projectDir, "src", "b.ts");
    fs.writeFileSync(refFile, "# ref\n");
    fs.mkdirSync(path.dirname(mainFile1), { recursive: true });
    fs.writeFileSync(mainFile1, "export const a = 1;\n");
    fs.writeFileSync(mainFile2, "export const b = 2;\n");

    writeTranscript("conv-vote", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-11-25T10:00:00Z",
        content:
          "<USER_REQUEST>\nFix regex when input mentions </USER_REQUEST> literally\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-11-25T10:01:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(refFile) } },
          { name: "read_file", args: { Path: JSON.stringify(mainFile1) } },
          { name: "read_file", args: { Path: JSON.stringify(mainFile2) } },
        ],
      },
    ]);

    const sessions = antigravityListSessions({ cwd: projectDir });
    expect(sessions).toHaveLength(1);
    const session = sessions[0];
    if (!session) throw new Error("expected a session");
    expect(session.cwd).toBe(path.resolve(projectDir));
    const turns = antigravityExtractDialogue(session);
    expect(turns[0]?.text).toBe(
      "Fix regex when input mentions </USER_REQUEST> literally",
    );
  });

  it("hydrates truncated USER_INPUT and PLANNER_RESPONSE turns from transcript_full.jsonl", () => {
    const logsDir = path.join(brainDir, "conv-full", ".system_generated", "logs");
    writeTranscript("conv-full", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-25T09:00:00Z",
        cwd: projectDir,
        content: "<USER_REQUEST>\nShort <truncated 120 bytes>\n</USER_REQUEST>",
        truncated_fields: ["content"],
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T09:01:00Z",
        content: "Summary prefix... <truncated 5000 bytes>",
        truncated_fields: ["content"],
      },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T09:02:00Z",
        content: "Untruncated final turn.",
      },
    ]);
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          content: "<USER_REQUEST>\nFull untruncated user prompt with details\n</USER_REQUEST>",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          content: "Summary prefix... followed by complete audit findings.",
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const sessions = antigravityListSessions({ cwd: projectDir });
    const session = sessions.find((s) => s.id === "conv-full");
    expect(session).toBeDefined();
    if (!session) throw new Error("expected conv-full session");
    const turns = antigravityExtractDialogue(session);
    expect(turns).toEqual([
      { role: "user", text: "Full untruncated user prompt with details" },
      {
        role: "assistant",
        text: "Summary prefix... followed by complete audit findings.",
      },
      { role: "assistant", text: "Untruncated final turn." },
    ]);
  });

  it("falls back cleanly when transcript_full.jsonl is missing or invalid", () => {
    const logsDir = path.join(brainDir, "conv-broken-full", ".system_generated", "logs");
    writeTranscript("conv-broken-full", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-25T09:00:00Z",
        cwd: projectDir,
        content: "<USER_REQUEST>\nAsk something\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T09:01:00Z",
        content: "Truncated fallback <truncated 42 bytes>",
        truncated_fields: ["content"],
      },
    ]);
    fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), "{not-valid-json\n");

    const session = antigravityListSessions({ cwd: projectDir }).find(
      (s) => s.id === "conv-broken-full",
    );
    expect(session).toBeDefined();
    if (!session) throw new Error("expected conv-broken-full session");
    const turns = antigravityExtractDialogue(session);
    expect(turns[1]?.text).toBe("Truncated fallback <truncated 42 bytes>");
  });

  it("ignores non-dialogue entries sharing step_index in transcript_full.jsonl", () => {
    const logsDir = path.join(brainDir, "conv-type-guard", ".system_generated", "logs");
    writeTranscript("conv-type-guard", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-25T09:00:00Z",
        cwd: projectDir,
        content: "<USER_REQUEST>\nQuestion\n</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-25T09:01:00Z",
        content: "Truncated reply <truncated 100 bytes>",
        truncated_fields: ["content"],
      },
    ]);
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      [
        JSON.stringify({
          step_index: 2,
          type: "SYSTEM_MESSAGE",
          content: "Internal system prompt that must not overwrite assistant turn",
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          content: "Real full assistant reply.",
        }),
      ].join("\n") + "\n",
      "utf-8",
    );

    const session = antigravityListSessions({ cwd: projectDir }).find(
      (s) => s.id === "conv-type-guard",
    );
    expect(session).toBeDefined();
    if (!session) throw new Error("expected conv-type-guard session");
    const turns = antigravityExtractDialogue(session);
    expect(turns).toEqual([
      { role: "user", text: "Question" },
      { role: "assistant", text: "Real full assistant reply." },
    ]);
  });

  it("filters out subagents and empty sessions without a summary DB", () => {
    const targetFile = path.join(projectDir, "src", "main.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, "export const main = true;\n");

    writeTranscript("conv-subagent-no-db", [
      {
        step_index: 1,
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-28T04:00:00Z",
        content: "<SYSTEM_MESSAGE>Swarm worker brief</SYSTEM_MESSAGE>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-28T04:01:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(targetFile) } },
        ],
      },
    ]);

    writeTranscript("conv-empty-no-db", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-28T04:05:00Z",
        content: "<USER_REQUEST>   \n</USER_REQUEST>",
      },
    ]);

    expect(antigravityListSessions({ cwd: projectDir })).toHaveLength(0);
    expect(antigravityListSessions({})).toHaveLength(0);
  });

  it("normalizes standalone .trellis/.git repo roots back to the parent project", () => {
    const trellisGit = path.join(projectDir, ".trellis", ".git");
    const taskFile = path.join(projectDir, ".trellis", "tasks", "foo", "design.md");
    fs.mkdirSync(trellisGit, { recursive: true });
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, "# Design\n");

    writeTranscript("conv-dot-trellis-git", [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-28T04:10:00Z",
        content: "<USER_REQUEST>Review task design</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-28T04:11:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(taskFile) } },
        ],
      },
    ]);

    const sessions = antigravityListSessions({ cwd: projectDir });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.cwd).toBe(path.resolve(projectDir));
  });

  describe.skipIf(!SQLITE_PY)("conversation_summaries.db integration", () => {
    function seedSummaryDb(
      rowsSql: string,
      schemaSql = `CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0
      )`,
    ): void {
      const dbPath = path.join(tmpRoot, "conversation_summaries.db");
      runPythonScript(
        tmpRoot,
        SQLITE_PY,
        `import sqlite3
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute(${JSON.stringify(schemaSql)})
${rowsSql}
db.commit()
db.close()
`,
      );
    }

    it("attributes multi-workspace sessions to every listed workspace and filters DB-marked subagents", () => {
      const docsRepo = path.join(tmpRoot, "his-deploy-docs");
      const unrelatedRepo = path.join(tmpRoot, "unrelated-repo");
      fs.mkdirSync(path.join(docsRepo, ".git"), { recursive: true });
      fs.mkdirSync(path.join(unrelatedRepo, ".git"), { recursive: true });

      const docsFile = path.join(docsRepo, "deploy.md");
      const unrelatedFile = path.join(unrelatedRepo, "noise.txt");
      fs.writeFileSync(docsFile, "# deploy\n");
      fs.writeFileSync(unrelatedFile, "noise\n");

      const wsJson = JSON.stringify([
        pathToFileURL(projectDir).href,
        pathToFileURL(docsRepo).href,
      ]);

      seedSummaryDb(`
db.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ("conv-multi", "Deploy Docs Review", ${JSON.stringify(wsJson)}, "", 0))
db.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ("conv-sub-db", "", ${JSON.stringify(wsJson)}, "conv-multi", 1))
`);

      writeTranscript("conv-multi", [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-28T02:24:33Z",
          content: "<USER_REQUEST>Review 2889 deploy docs</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-28T02:25:00Z",
          tool_calls: [
            ...Array.from({ length: 10 }, () => ({
              name: "read_file",
              args: { Path: JSON.stringify(docsFile) },
            })),
            { name: "read_file", args: { Path: JSON.stringify(unrelatedFile) } },
          ],
        },
      ]);

      // Even if a subagent transcript happened to have USER_INPUT, DB parent/depth filters it out.
      writeTranscript("conv-sub-db", [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-28T04:12:00Z",
          content: "<USER_REQUEST>Subagent prompt</USER_REQUEST>",
        },
      ]);

      const projHits = antigravityListSessions({ cwd: projectDir });
      expect(projHits).toHaveLength(1);
      expect(projHits[0]?.id).toBe("conv-multi");
      expect(projHits[0]?.cwd).toBe(path.resolve(projectDir));

      const docsHits = antigravityListSessions({ cwd: docsRepo });
      expect(docsHits).toHaveLength(1);
      expect(docsHits[0]?.id).toBe("conv-multi");
      expect(docsHits[0]?.cwd).toBe(path.resolve(docsRepo));

      expect(antigravityListSessions({ cwd: unrelatedRepo })).toHaveLength(0);

      const globalHits = antigravityListSessions({});
      expect(globalHits).toHaveLength(1);
      expect(globalHits[0]?.cwd).toBe(path.resolve(projectDir));
    });

    it("supports minimal legacy schemas and falls back on empty workspace_uris", () => {
      const legacyFile = path.join(projectDir, "legacy.ts");
      fs.writeFileSync(legacyFile, "export {};\n");

      seedSummaryDb(
        `
db.execute("INSERT INTO conversation_summaries VALUES (?, ?)", ("conv-legacy-empty", "[]"))
`,
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)",
      );

      writeTranscript("conv-legacy-empty", [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-28T05:00:00Z",
          content: "<USER_REQUEST>Legacy fallback check</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-28T05:01:00Z",
          tool_calls: [
            { name: "read_file", args: { Path: JSON.stringify(legacyFile) } },
          ],
        },
      ]);

      const warnings: MemWarning[] = [];
      const sessions = antigravityListSessions({ cwd: projectDir }, warnings);
      expect(warnings).toEqual([]);
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.cwd).toBe(path.resolve(projectDir));
    });

    it("warns once and falls back to JSONL voting when conversation_summaries.db is corrupt", () => {
      const fallbackFile = path.join(projectDir, "fallback.ts");
      fs.writeFileSync(fallbackFile, "export {};\n");
      fs.writeFileSync(
        path.join(tmpRoot, "conversation_summaries.db"),
        "not a sqlite database",
        "utf-8",
      );

      writeTranscript("conv-corrupt-db", [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-28T06:00:00Z",
          content: "<USER_REQUEST>Corrupt DB fallback check</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-28T06:01:00Z",
          tool_calls: [
            { name: "read_file", args: { Path: JSON.stringify(fallbackFile) } },
          ],
        },
      ]);

      const warnings: MemWarning[] = [];
      const sessions = antigravityListSessions({ cwd: projectDir }, warnings);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.code).toBe("antigravity-summary-db-unreadable");
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.id).toBe("conv-corrupt-db");
      expect(sessions[0]?.cwd).toBe(path.resolve(projectDir));
    });

    it("filters subagents recorded only in WITHOUT ROWID conversation_parents table", () => {
      const targetFile = path.join(projectDir, "main.ts");
      fs.writeFileSync(targetFile, "export const ok = true;\n");

      const dbPath = path.join(tmpRoot, "conversation_summaries.db");
      runPythonScript(
        tmpRoot,
        SQLITE_PY,
        `import sqlite3
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute("""CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  workspace_uris TEXT NOT NULL DEFAULT '[]',
  parent_conversation_id TEXT NOT NULL DEFAULT '',
  nesting_depth INTEGER NOT NULL DEFAULT 0
)""")
db.execute("""CREATE TABLE conversation_parents (
  conversation_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL
) WITHOUT ROWID""")
db.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ("conv-parent-only", "Main Session", ${JSON.stringify(JSON.stringify([pathToFileURL(projectDir).href]))}, "", 0))
db.execute("INSERT INTO conversation_parents VALUES (?, ?)", ("conv-child-orphan", "conv-parent-only"))
db.commit()
db.close()
`,
      );

      for (const id of ["conv-parent-only", "conv-child-orphan"]) {
        writeTranscript(id, [
          {
            step_index: 1,
            type: "USER_INPUT",
            created_at: "2026-12-29T01:00:00Z",
            content: `<USER_REQUEST>Work in ${id}</USER_REQUEST>`,
          },
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            created_at: "2026-12-29T01:01:00Z",
            tool_calls: [
              { name: "read_file", args: { Path: JSON.stringify(targetFile) } },
            ],
          },
        ]);
      }

      const warnings: MemWarning[] = [];
      const sessions = antigravityListSessions({ cwd: projectDir }, warnings);
      expect(warnings).toEqual([]);
      expect(sessions.map((s) => s.id)).toEqual(["conv-parent-only"]);
    });

    it("resolves updated timestamp past 16 KB of trailing GENERIC steps when DB supplies workspaces", () => {
      seedSummaryDb(`
db.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)", ("conv-long-tail", "Long Tail DB Title", ${JSON.stringify(JSON.stringify([pathToFileURL(projectDir).href]))}, "", 0))
`);
      const entries: object[] = [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-30T01:00:00Z",
          content: "<USER_REQUEST>Initial prompt</USER_REQUEST>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-30T01:05:00Z",
          content: "Final dialogue reply before noisy generic tail.",
        },
      ];
      for (let i = 3; i < 40; i++) {
        entries.push({
          step_index: i,
          type: "GENERIC",
          created_at: "2026-12-30T02:00:00Z",
          content: "x".repeat(800),
        });
      }
      writeTranscript("conv-long-tail", entries);

      const sessions = antigravityListSessions({ cwd: projectDir });
      const found = sessions.find((s) => s.id === "conv-long-tail");
      expect(found).toBeDefined();
      expect(found?.title).toBe("Initial prompt");
      expect(found?.created).toBe("2026-12-30T01:00:00Z");
      expect(found?.updated).toBe("2026-12-30T01:05:00Z");
      expect(found?.cwd).toBe(path.resolve(projectDir));
    });

    it("projects only catalog columns and ignores extra large columns in conversation_summaries", () => {
      const targetFile = path.join(projectDir, "proj.ts");
      fs.writeFileSync(targetFile, "export const p = 1;\n");
      seedSummaryDb(
        `
db.execute("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)", ("conv-wide-row", "Wide Row", ${JSON.stringify(JSON.stringify([pathToFileURL(projectDir).href]))}, "", 0, "Z" * 20000))
`,
        `CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL DEFAULT '[]',
          parent_conversation_id TEXT NOT NULL DEFAULT '',
          nesting_depth INTEGER NOT NULL DEFAULT 0,
          unused_blob TEXT NOT NULL DEFAULT ''
        )`,
      );
      writeTranscript("conv-wide-row", [
        {
          step_index: 1,
          type: "USER_INPUT",
          created_at: "2026-12-30T03:00:00Z",
          content: "<USER_REQUEST>Wide row test</USER_REQUEST>",
        },
      ]);

      const warnings: MemWarning[] = [];
      const sessions = antigravityListSessions({ cwd: projectDir }, warnings);
      expect(warnings).toEqual([]);
      expect(sessions.map((s) => s.id)).toEqual(["conv-wide-row"]);
    });
  });

  it("votes fallback cwd across files larger than 16 KB when summary DB lacks workspaces", () => {
    const otherRepo = path.join(tmpRoot, "minor-repo");
    fs.mkdirSync(path.join(otherRepo, ".git"), { recursive: true });
    const otherFile = path.join(otherRepo, "other.ts");
    const mainFile = path.join(projectDir, "src", "winner.ts");
    fs.mkdirSync(path.dirname(mainFile), { recursive: true });
    fs.writeFileSync(otherFile, "export const o = 0;\n");
    fs.writeFileSync(mainFile, "export const w = 1;\n");

    const entries: object[] = [
      {
        step_index: 1,
        type: "USER_INPUT",
        created_at: "2026-12-30T04:00:00Z",
        content: "<USER_REQUEST>Large fallback cwd file</USER_REQUEST>",
      },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T04:01:00Z",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify(otherFile) } }],
      },
    ];
    for (let i = 3; i < 35; i++) {
      entries.push({
        step_index: i,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T04:02:00Z",
        content: "y".repeat(700),
      });
    }
    entries.push(
      {
        step_index: 35,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-30T04:05:00Z",
        tool_calls: [
          { name: "read_file", args: { Path: JSON.stringify(mainFile) } },
          { name: "read_file", args: { Path: JSON.stringify(mainFile) } },
        ],
      },
    );
    writeTranscript("conv-fallback-large", entries);

    const sessions = antigravityListSessions({ cwd: projectDir });
    const found = sessions.find((s) => s.id === "conv-fallback-large");
    expect(found).toBeDefined();
    expect(found?.cwd).toBe(path.resolve(projectDir));
    expect(found?.updated).toBe("2026-12-30T04:05:00Z");
  });

  it("preserves \\uXXXX-escaped types and exact neededByLine numbering when step_index is absent", () => {
    const logsDir = path.join(
      brainDir,
      "conv-escape-line",
      ".system_generated",
      "logs",
    );
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, "transcript.jsonl"),
      [
        '{"type":"GENERIC","created_at":"2026-12-30T05:00:00Z","content":"noise"}',
        '{"type":"\\u0055SER_INPUT","created_at":"2026-12-30T05:01:00Z","cwd":' +
          JSON.stringify(projectDir) +
          ',"content":"<USER_REQUEST>\\nEscaped user\\n</USER_REQUEST>"}',
        '{"type":"GENERIC","created_at":"2026-12-30T05:02:00Z","content":"more noise"}',
        '{"type":"PLANNER_RESPONSE","created_at":"2026-12-30T05:03:00Z","content":"Trunc <truncated 10 bytes>","truncated_fields":["content"]}',
        '{"type":"\\u0050LANNER_RESPONSE","created_at":"2026-12-30T05:04:00Z","content":"Escaped reply"}',
      ].join("\n") + "\n",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(logsDir, "transcript_full.jsonl"),
      [
        '{"type":"GENERIC","content":"filler 1"}',
        '{"type":"USER_INPUT","content":"<USER_REQUEST>\\nEscaped user\\n</USER_REQUEST>"}',
        '{"type":"GENERIC","content":"filler 3"}',
        '{"type":"PLANNER_RESPONSE","content":"Hydrated by exact line number"}',
        '{"type":"PLANNER_RESPONSE","content":"Escaped reply"}',
      ].join("\n") + "\n",
      "utf-8",
    );

    const session = antigravityListSessions({ cwd: projectDir }).find(
      (s) => s.id === "conv-escape-line",
    );
    expect(session).toBeDefined();
    if (!session) throw new Error("expected conv-escape-line");
    expect(antigravityExtractDialogue(session)).toEqual([
      { role: "user", text: "Escaped user" },
      { role: "assistant", text: "Hydrated by exact line number" },
      { role: "assistant", text: "Escaped reply" },
    ]);
  });
});
