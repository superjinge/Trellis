/**
 * Unit tests for the zero-dependency read-only SQLite parser.
 *
 * Fixtures are real SQLite files built with the system `python3`/`py` sqlite3
 * module (core cannot ship `better-sqlite3`, and writing a full SQLite *writer*
 * is out of scope). Tests skip gracefully when no Python interpreter is on
 * PATH so CI environments without Python do not fail.
 */

import { describe, it, expect, afterAll, vi } from "vitest";
import nodeFsDefault, * as nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { execFileSync } from "node:child_process";
import {
  openSqliteReadOnly,
  SqliteParseError,
  SqliteSnapshotUnstableError,
} from "../../src/mem/internal/sqlite-readonly.js";
import { scanAndDiscard } from "../../src/mem/internal/sqlite-adapter.js";

// ---------- python detection ----------

/** Detect a usable Python interpreter with the `sqlite3` stdlib module. */
function findPython(): string[] | null {
  const candidates =
    process.platform === "win32" ? ["py", "python"] : ["python3", "python"];
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ["-c", "import sqlite3"], { stdio: "ignore" });
      return [cmd];
    } catch {
      /* try next */
    }
  }
  return null;
}

const PYTHON = findPython();
const SKIP = PYTHON === null;

/** Run a Python script by writing it to a temp file (avoids shell-quoting
 * issues with embedded JSON/SQL). */
function runPy(script: string): string {
  if (!PYTHON || PYTHON.length === 0) throw new Error("python not available");
  const pyCmd = PYTHON[0];
  if (!pyCmd) throw new Error("python not available");
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "py-build-"));
  const file = nodePath.join(dir, "build.py");
  nodeFs.writeFileSync(file, script);
  try {
    return execFileSync(pyCmd, [file], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  } finally {
    nodeFs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Python literal for a JS value (string/number/null). */
function pyLit(v: unknown): string {
  if (v === null) return "None";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return JSON.stringify(v);
  throw new Error(`unsupported pyLit type for ${String(v)}`);
}

// ---------- fixture builders ----------

interface FixtureSpec {
  schema: string[];
  rows: Record<string, Record<string, unknown>[]>;
}

/** Build a SQLite file at `dbPath` with the given schema + rows. */
function buildSqlite(dbPath: string, spec: FixtureSpec): void {
  nodeFs.mkdirSync(nodePath.dirname(dbPath), { recursive: true });
  const tableCreates = spec.schema
    .map((s) => `db.executescript(${JSON.stringify(s)})`)
    .join("\n");
  const inserts = Object.entries(spec.rows)
    .flatMap(([table, rows]) =>
      rows.map((r) => {
        const cols = Object.keys(r);
        const placeholders = cols.map(() => "?").join(", ");
        const pyVals = cols.map((c) => pyLit(r[c])).join(", ");
        return `db.execute(${JSON.stringify(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`)}, (${pyVals},))`;
      }),
    )
    .join("\n");
  runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(dbPath)}):
    os.remove(${JSON.stringify(dbPath)})
db = sqlite3.connect(${JSON.stringify(dbPath)})
${tableCreates}
${inserts}
db.commit()
db.close()
`);
}

/** Build a SQLite file in WAL mode with extra rows committed only to the WAL.
 * `wal_autocheckpoint=0` prevents close-time checkpoint from folding the WAL
 * back into the main db. */
function buildSqliteWithWal(
  dbPath: string,
  spec: FixtureSpec,
  walRows: { table: string; row: Record<string, unknown> }[],
): void {
  nodeFs.mkdirSync(nodePath.dirname(dbPath), { recursive: true });
  const tableCreates = spec.schema
    .map((s) => `db.executescript(${JSON.stringify(s)})`)
    .join("\n");
  const mainInserts = Object.entries(spec.rows)
    .flatMap(([table, rows]) =>
      rows.map((r) => {
        const cols = Object.keys(r);
        const placeholders = cols.map(() => "?").join(", ");
        const pyVals = cols.map((c) => pyLit(r[c])).join(", ");
        return `db.execute(${JSON.stringify(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders})`)}, (${pyVals},))`;
      }),
    )
    .join("\n");
  const walInserts = walRows
    .map((w) => {
      const cols = Object.keys(w.row);
      const placeholders = cols.map(() => "?").join(", ");
      const pyVals = cols.map((c) => pyLit(w.row[c])).join(", ");
      return `db.execute(${JSON.stringify(`INSERT INTO ${w.table} (${cols.join(", ")}) VALUES (${placeholders})`)}, (${pyVals},))`;
    })
    .join("\n");
  runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(dbPath)}):
    os.remove(${JSON.stringify(dbPath)})
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA wal_autocheckpoint=0")
${tableCreates}
${mainInserts}
db.commit()
${walInserts}
db.commit()
# Do NOT call db.close() — Python's sqlite3 runs a final checkpoint on close,
# which would fold the WAL back into the main file and defeat this test. Force
# an exit so the WAL frames stay on disk.
os._exit(0)
`);
}

// ---------- test suite ----------

describe.skipIf(SKIP)("sqlite-readonly parser", () => {
  const tmpDir = nodeFs.mkdtempSync(
    nodePath.join(nodeOs.tmpdir(), "trellis-sqlite-"),
  );
  const dbPath = nodePath.join(tmpDir, "test.db");

  afterAll(() => {
    nodeFs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists tables and reads rows", () => {
    buildSqlite(dbPath, {
      schema: [
        "CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT)",
        "CREATE TABLE count_only (n INTEGER)",
      ],
      rows: {
        session: [
          { id: "s1", title: "first", directory: "/a/b" },
          { id: "s2", title: "second", directory: "/c" },
        ],
        count_only: [{ n: 42 }],
      },
    });

    const db = openSqliteReadOnly(dbPath);
    const tables = db.listTables().map((t) => t.name);
    expect(tables).toContain("session");
    expect(tables).toContain("count_only");

    const rows = db.scanTable("session");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.id).toBe("s1");
    expect(rows[0]?.title).toBe("first");
    expect(rows[1]?.directory).toBe("/c");

    const nums = db.scanTable("count_only");
    expect(nums[0]?.n).toBe(42);
    db.close();
  });

  it("keys rows by column name when CREATE TABLE has -- comments between columns", () => {
    buildSqlite(dbPath, {
      schema: [
        `CREATE TABLE message_nodes (
  row_id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  node_id INTEGER NOT NULL,           -- node_id within this session's forest
  parent_node_id INTEGER,             -- NULL for root nodes
  chat_message TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`,
      ],
      rows: {
        message_nodes: [
          {
            session_id: "s1",
            node_id: 1,
            parent_node_id: null,
            chat_message: "hello",
            created_at: 1700000000,
          },
        ],
      },
    });
    const db = openSqliteReadOnly(dbPath);
    expect(db.scanTable("message_nodes")).toEqual([
      {
        row_id: 1,
        session_id: "s1",
        node_id: 1,
        parent_node_id: null,
        chat_message: "hello",
        created_at: 1700000000,
      },
    ]);
    db.close();
  });

  it.skipIf(process.platform === "win32")(
    "reads a sparse database larger than the readFileSync limit",
    () => {
      const largeDbPath = nodePath.join(tmpDir, "large.db");
      buildSqlite(largeDbPath, {
        schema: ["CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)"],
        rows: { session: [{ id: "s1", title: "still-readable" }] },
      });
      // APFS/ext4 create a hole here; skip Windows because extending a file is
      // not guaranteed to stay sparse and could allocate or zero-fill 2 GiB.
      nodeFs.truncateSync(largeDbPath, 2 * 1024 ** 3);

      const db = openSqliteReadOnly(largeDbPath);
      expect(db.scanTable("session")).toEqual([
        { id: "s1", title: "still-readable" },
      ]);
      db.close();
    },
  );

  it("retries partial positional reads", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)"],
      rows: { session: [{ id: "s1", title: "partial" }] },
    });
    const readSync = nodeFs.readSync;
    const readSpy = vi
      .spyOn(nodeFsDefault, "readSync")
      .mockImplementation((fd, buffer, offset, length, position) =>
        readSync(
          fd,
          buffer,
          offset,
          Math.max(1, Math.ceil(length / 2)),
          position,
        ),
      );
    syncBuiltinESMExports();

    try {
      const db = openSqliteReadOnly(dbPath);
      try {
        expect(db.scanTable("session")).toEqual([
          { id: "s1", title: "partial" },
        ]);
      } finally {
        db.close();
      }
    } finally {
      readSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("normalizes lazy read errors as SqliteParseError", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE session (id TEXT PRIMARY KEY)"],
      rows: { session: [{ id: "s1" }] },
    });
    const db = openSqliteReadOnly(dbPath);
    const readSpy = vi
      .spyOn(nodeFsDefault, "readSync")
      .mockImplementation(() => {
        const error = new Error(
          "simulated read failure",
        ) as NodeJS.ErrnoException;
        error.code = "EIO";
        throw error;
      });
    syncBuiltinESMExports();

    try {
      expect(() => db.listTables()).toThrow(SqliteParseError);
    } finally {
      readSpy.mockRestore();
      syncBuiltinESMExports();
      db.close();
    }
  });

  it("handles NULL values", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE t (id INTEGER, a TEXT, b INTEGER)"],
      rows: { t: [{ id: 1, a: null, b: null }] },
    });
    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("t");
    expect(rows[0]?.a).toBeNull();
    expect(rows[0]?.b).toBeNull();
    db.close();
  });

  it("reads long TEXT that overflows into overflow pages", () => {
    const long = "x".repeat(30_000);
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE big (id INTEGER, payload TEXT)"],
      rows: { big: [{ id: 1, payload: long }] },
    });
    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("big");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toBe(long);
    db.close();
  });

  it("reads rows committed only to the WAL", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    buildSqliteWithWal(
      dbPath,
      {
        schema: ["CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)"],
        rows: { session: [{ id: "main", title: "in-main" }] },
      },
      [{ table: "session", row: { id: "wal1", title: "in-wal" } }],
    );
    // sanity: a WAL file should exist
    expect(nodeFs.existsSync(dbPath + "-wal")).toBe(true);

    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("session");
    const ids = rows.map((r) => r.id).sort();
    expect(ids).toEqual(["main", "wal1"]);
    db.close();
  });

  it("keeps its captured WAL snapshot after a later WAL commit", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    buildSqliteWithWal(
      dbPath,
      {
        schema: ["CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)"],
        rows: { session: [{ id: "main", title: "in-main" }] },
      },
      [{ table: "session", row: { id: "wal1", title: "captured" } }],
    );

    const mainBefore = nodeFs.readFileSync(dbPath);
    const walSizeBefore = nodeFs.statSync(dbPath + "-wal").size;
    const db = openSqliteReadOnly(dbPath);
    runPy(`import sqlite3, os
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA wal_autocheckpoint=0")
db.execute("INSERT INTO session (id, title) VALUES (?, ?)", ("wal2", "later"))
db.commit()
os._exit(0)
`);

    expect(nodeFs.readFileSync(dbPath)).toEqual(mainBefore);
    expect(nodeFs.statSync(dbPath + "-wal").size).toBeGreaterThan(
      walSizeBefore,
    );
    expect(
      db
        .scanTable("session")
        .map((row) => row.id)
        .sort(),
    ).toEqual(["main", "wal1"]);
    db.close();
  });

  it("rejects a WAL frame whose cumulative checksum is corrupt", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    buildSqliteWithWal(
      dbPath,
      {
        schema: ["CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT)"],
        rows: { session: [{ id: "main", title: "in-main" }] },
      },
      [{ table: "session", row: { id: "wal1", title: "in-wal" } }],
    );
    const walPath = dbPath + "-wal";
    const wal = nodeFs.readFileSync(walPath);
    const pageSize = wal.readUInt32BE(8);
    expect(pageSize).toBeGreaterThan(0);
    const firstPageByte = 32 + 24;
    wal[firstPageByte] = (wal[firstPageByte] ?? 0) ^ 0x01;
    nodeFs.writeFileSync(walPath, wal);

    expect(() => openSqliteReadOnly(dbPath)).toThrow(/checksum mismatch/);
  });

  it("filters rows during table traversal", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE t (id INTEGER PRIMARY KEY, value TEXT)"],
      rows: {
        t: [
          { id: 1, value: "one" },
          { id: 2, value: "two" },
          { id: 3, value: "three" },
        ],
      },
    });
    const db = openSqliteReadOnly(dbPath);
    expect(db.scanTable("t", (row) => row.id === 2)).toEqual([
      { id: 2, value: "two" },
    ]);
    db.close();
  });

  it("returns [] for a missing table", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE real (id INTEGER)"],
      rows: { real: [{ id: 1 }] },
    });
    const db = openSqliteReadOnly(dbPath);
    expect(db.scanTable("does_not_exist")).toEqual([]);
    db.close();
  });

  it("throws SqliteParseError on a non-SQLite file", () => {
    const bogus = nodePath.join(tmpDir, "bogus.db");
    nodeFs.writeFileSync(bogus, "this is not sqlite");
    expect(() => openSqliteReadOnly(bogus)).toThrow(SqliteParseError);
  });

  it("scanTableSafe returns [] instead of throwing on a bad file", async () => {
    const { scanTableSafe } =
      await import("../../src/mem/internal/sqlite-readonly.js");
    const bogus = nodePath.join(tmpDir, "bogus2.db");
    nodeFs.writeFileSync(bogus, "nope");
    expect(scanTableSafe(bogus, "session")).toEqual([]);
  });

  it("traverses interior pages for a large multi-page table", () => {
    // ~2000 rows forces the table b-tree to grow an interior page (root) with
    // multiple leaf children at the default 4 KB page size. This exercises
    // walkInterior + the right-most-child pointer.
    const rows = Array.from({ length: 2000 }, (_, i) => ({
      id: i,
      payload: `row-${i}`,
    }));
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE big (id INTEGER PRIMARY KEY, payload TEXT)"],
      rows: { big: rows },
    });
    const db = openSqliteReadOnly(dbPath);
    const out = db.scanTable("big");
    expect(out).toHaveLength(2000);
    // b-tree key order (rowid asc) — check a few spots including first/last.
    expect(out[0]?.id).toBe(0);
    expect(out[1999]?.id).toBe(1999);
    expect(out[1000]?.payload).toBe("row-1000");
    db.close();
  });

  it("decodes float64 and multi-byte UTF-8 text", () => {
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE t (id INTEGER, v REAL, s TEXT)"],
      rows: {
        t: [
          { id: 1, v: 3.14, s: "héllo 世界" },
          { id: 2, v: 1e10, s: "emoji 🎉 naissance" },
        ],
      },
    });
    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("t");
    expect(rows[0]?.v).toBeCloseTo(3.14, 6);
    expect(rows[1]?.v).toBe(1e10);
    expect(rows[0]?.s).toBe("héllo 世界");
    expect(rows[1]?.s).toBe("emoji 🎉 naissance");
    db.close();
  });

  it("returns [] for an empty table (leaf page with ncells=0)", () => {
    buildSqlite(dbPath, {
      schema: [
        "CREATE TABLE empty (id INTEGER)",
        "CREATE TABLE has (id INTEGER)",
      ],
      rows: { empty: [], has: [{ id: 1 }] },
    });
    const db = openSqliteReadOnly(dbPath);
    expect(db.scanTable("empty")).toEqual([]);
    expect(db.scanTable("has")).toHaveLength(1);
    db.close();
  });

  it("sees the WAL-overwritten version of a row (not just new rows)", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    // Insert a row in the main db, then UPDATE it via WAL without checkpoint.
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"],
      rows: { t: [{ id: 1, v: "original" }] },
    });
    // Append a WAL frame that overwrites the row's page with a new value.
    // We do it by re-opening in WAL mode and UPDATE-ing, then os._exit before
    // close-time checkpoint folds it back.
    const walScript = `import sqlite3, os
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute("PRAGMA journal_mode=WAL")
db.execute("PRAGMA wal_autocheckpoint=0")
db.execute("UPDATE t SET v = 'updated-in-wal' WHERE id = 1")
db.execute("INSERT INTO t (id, v) VALUES (2, 'new-in-wal')")
db.commit()
os._exit(0)
`;
    const pyDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "py-wal-"));
    const pyFile = nodePath.join(pyDir, "w.py");
    nodeFs.writeFileSync(pyFile, walScript);
    const pyCmd = PYTHON[0];
    if (!pyCmd) throw new Error("python unavailable");
    try {
      execFileSync(pyCmd, [pyFile], { stdio: "ignore" });
    } finally {
      nodeFs.rmSync(pyDir, { recursive: true, force: true });
    }
    expect(nodeFs.existsSync(dbPath + "-wal")).toBe(true);

    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("t");
    // The overwritten value must be the WAL version, not the stale main-db one.
    const r1 = rows.find((r) => r.id === 1);
    const r2 = rows.find((r) => r.id === 2);
    expect(r1?.v).toBe("updated-in-wal");
    expect(r2?.v).toBe("new-in-wal");
    db.close();
  });

  it("parses column names dropping table-level constraints", () => {
    buildSqlite(dbPath, {
      schema: [
        "CREATE TABLE t (id INTEGER, name TEXT, PRIMARY KEY(id), UNIQUE(name))",
      ],
      rows: { t: [{ id: 1, name: "x" }] },
    });
    const db = openSqliteReadOnly(dbPath);
    const row = db.scanTable("t")[0];
    // Columns should be exactly id + name; constraints dropped.
    expect(Object.keys(row ?? {}).sort()).toEqual(["id", "name"]);
    db.close();
  });

  it("reads multi-page WITHOUT ROWID tables across 0x02 interior and 0x0a leaf index pages", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    const count = 180;
    const pyScript = `import sqlite3
db = sqlite3.connect(${JSON.stringify(dbPath)})
db.execute("PRAGMA page_size = 1024")
db.execute("CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID")
rows = [(f"child-{i:04d}-{'x'*20}", f"parent-{i%10:02d}-{'p'*20}") for i in range(${count})]
db.executemany("INSERT INTO conversation_parents VALUES (?, ?)", rows)
db.commit()
db.close()
`;
    const pyDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "py-wor-"));
    const pyFile = nodePath.join(pyDir, "w.py");
    nodeFs.writeFileSync(pyFile, pyScript);
    const pyCmd = PYTHON[0];
    if (!pyCmd) throw new Error("python unavailable");
    try {
      execFileSync(pyCmd, [pyFile], { stdio: "ignore" });
    } finally {
      nodeFs.rmSync(pyDir, { recursive: true, force: true });
    }

    const db = openSqliteReadOnly(dbPath);
    const rows = db.scanTable("conversation_parents");
    expect(rows).toHaveLength(count);
    const seen = new Set(rows.map((r) => r.conversation_id));
    expect(seen.size).toBe(count);
    expect(rows.find((r) => r.conversation_id === `child-0000-${"x".repeat(20)}`)?.parent_id).toBe(
      `parent-00-${"p".repeat(20)}`,
    );
    expect(rows.find((r) => r.conversation_id === `child-0179-${"x".repeat(20)}`)?.parent_id).toBe(
      `parent-09-${"p".repeat(20)}`,
    );
    db.close();
  });

  it("handles non-prefix composite WITHOUT ROWID PKs and ignores comment/literal false positives", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    buildSqlite(dbPath, {
      schema: [
        "CREATE TABLE kv_comp (a TEXT, b TEXT, c INTEGER, PRIMARY KEY (c, a)) WITHOUT ROWID",
        "CREATE TABLE rowid_comment (id INTEGER PRIMARY KEY, note TEXT) -- without rowid",
        `CREATE TABLE rowid_literal (id INTEGER PRIMARY KEY, label TEXT DEFAULT 'WITHOUT ROWID')`,
      ],
      rows: {
        kv_comp: [
          { a: "alpha", b: "first", c: 2 },
          { a: "beta", b: "second", c: 1 },
        ],
        rowid_comment: [{ id: 10, note: "still rowid" }],
        rowid_literal: [{ id: 20, label: "still rowid too" }],
      },
    });
    const db = openSqliteReadOnly(dbPath);
    const comp = db.scanTable("kv_comp");
    expect(comp).toHaveLength(2);
    expect(comp.find((r) => r.c === 1)).toEqual({ a: "beta", b: "second", c: 1 });
    expect(comp.find((r) => r.c === 2)).toEqual({ a: "alpha", b: "first", c: 2 });
    expect(db.scanTable("rowid_comment")).toEqual([{ id: 10, note: "still rowid" }]);
    expect(db.scanTable("rowid_literal")).toEqual([{ id: 20, label: "still rowid too" }]);
    db.close();
  });

  it("throws SqliteParseError on truncated payload sizes", () => {
    nodeFs.rmSync(dbPath, { force: true });
    nodeFs.rmSync(dbPath + "-wal", { force: true });
    nodeFs.rmSync(dbPath + "-shm", { force: true });
    buildSqlite(dbPath, {
      schema: ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"],
      rows: { t: [{ id: 1, v: "hello world" }] },
    });
    const raw = Buffer.from(nodeFs.readFileSync(dbPath));
    // Corrupt page 2 (leaf table page) cell payload size varint to claim 0x0fff_ffff bytes
    const pageSize = raw.readUInt16BE(16) || 65536;
    const p2 = raw.subarray(pageSize, pageSize * 2);
    const cellPtr = p2.readUInt16BE(8);
    // Write 4-byte varint encoding huge payload length (> file size)
    p2[cellPtr] = 0x8f;
    p2[cellPtr + 1] = 0xff;
    p2[cellPtr + 2] = 0xff;
    p2[cellPtr + 3] = 0x7f;
    nodeFs.writeFileSync(dbPath, raw);
    const db = openSqliteReadOnly(dbPath);
    expect(() => db.scanTable("t")).toThrow(SqliteParseError);
    db.close();
  });

  it("#1 caches sqlite_master across calls and preserves snapshot stability checks", () => {
    const cacheDb = nodePath.join(tmpDir, "cache.db");
    buildSqlite(cacheDb, {
      schema: ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"],
      rows: { t: [{ id: 1, v: "a" }] },
    });
    const readSync = nodeFs.readSync;
    let reads = 0;
    const readSpy = vi
      .spyOn(nodeFsDefault, "readSync")
      .mockImplementation((fd, buffer, offset, length, position) => {
        reads += 1;
        return readSync(fd, buffer, offset, length, position);
      });
    syncBuiltinESMExports();

    const db = openSqliteReadOnly(cacheDb);
    try {
      reads = 0;
      const first = db.listTables();
      expect(reads).toBeGreaterThan(0);
      // Mutating caller's copy must not corrupt cached catalog.
      first.push({ name: "injected", rootPgno: 99, sql: "" });

      reads = 0;
      const second = db.listTables();
      expect(reads).toBe(0);
      expect(second.map((t) => t.name)).toEqual(["t"]);

      // Replace main DB file on disk so snapshot stamp changes.
      const replacement = `${cacheDb}.new`;
      buildSqlite(replacement, {
        schema: ["CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)"],
        rows: { t: [{ id: 1, v: "mutated" }] },
      });
      nodeFs.renameSync(replacement, cacheDb);

      expect(() => db.listTables()).toThrow(SqliteSnapshotUnstableError);
      expect(() => db.scanTable("t")).toThrow(SqliteSnapshotUnstableError);
      expect(() => db.seekRowid("t", 1)).toThrow(SqliteSnapshotUnstableError);
      expect(() => db.scanIndexPrefix("t", ["id"], [1])).toThrow(
        SqliteSnapshotUnstableError,
      );
    } finally {
      readSpy.mockRestore();
      syncBuiltinESMExports();
      db.close();
    }
  });

  it("#2 seeks 10k-row overflow table in <=4 page reads and skips overflow chains on projected scan", () => {
    const bigDb = nodePath.join(tmpDir, "big10k.db");
    runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(bigDb)}):
    os.remove(${JSON.stringify(bigDb)})
db = sqlite3.connect(${JSON.stringify(bigDb)})
db.execute("PRAGMA page_size = 4096")
db.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, payload TEXT NOT NULL)")
db.execute("CREATE INDEX idx_messages_session_seq ON messages (session_id, seq)")
pad = "X" * 6000
rows = [
    (i, f"sess-{((i - 1) // 20):04d}", (i - 1) % 20, "user" if ((i - 1) % 2) == 0 else "assistant", f"msg-{i}-{pad}")
    for i in range(1, 10001)
]
db.executemany("INSERT INTO messages (id, session_id, seq, role, payload) VALUES (?, ?, ?, ?, ?)", rows)
db.commit()
db.close()
`);

    const readSync = nodeFs.readSync;
    let reads = 0;
    const readSpy = vi
      .spyOn(nodeFsDefault, "readSync")
      .mockImplementation((fd, buffer, offset, length, position) => {
        reads += 1;
        return readSync(fd, buffer, offset, length, position);
      });
    syncBuiltinESMExports();

    const db = openSqliteReadOnly(bigDb);
    try {
      // Warm master catalog once.
      db.listTables();

      // seekRowid must take <= 4 page reads across start/middle/end/missing.
      for (const targetId of [1, 2500, 5000, 7321, 9999, 10000]) {
        reads = 0;
        const row = db.seekRowid("messages", targetId, [
          "id",
          "session_id",
          "seq",
          "role",
        ]);
        expect(reads).toBeLessThanOrEqual(4);
        expect(row).toEqual({
          id: targetId,
          session_id: `sess-${String(Math.floor((targetId - 1) / 20)).padStart(4, "0")}`,
          seq: (targetId - 1) % 20,
          role: (targetId - 1) % 2 === 0 ? "user" : "assistant",
        });
      }

      reads = 0;
      expect(db.seekRowid("messages", 99999)).toBeUndefined();
      expect(reads).toBeLessThanOrEqual(4);
      expect(db.seekRowid("messages", 1.5)).toBeUndefined();
      expect(db.seekRowid("messages", Number.NaN)).toBeUndefined();
      expect(db.seekRowid("missing", 1)).toBeUndefined();

      // Projected scanTable skips all 10,000 overflow pages.
      reads = 0;
      const full = db.scanTable("messages", (r) => r.id === 7321);
      const fullReads = reads;
      expect(full).toHaveLength(1);

      reads = 0;
      const proj = db.scanTable("messages", {
        columns: ["id", "session_id", "seq", "role"],
        predicate: (r) => r.session_id === "sess-0250",
      });
      const projReads = reads;
      expect(proj).toHaveLength(20);
      // Unprojected scan touches 10k overflow pages + 5k table pages (~15k reads).
      // Projected scan must skip all 10k overflow pages.
      expect(fullReads - projReads).toBeGreaterThanOrEqual(10_000);

      // scanAndDiscard with columns also skips all 10k overflow pages.
      reads = 0;
      let discarded = 0;
      scanAndDiscard(
        db,
        "messages",
        () => {
          discarded += 1;
        },
        ["id", "session_id"],
      );
      expect(discarded).toBe(10_000);
      expect(fullReads - reads).toBeGreaterThanOrEqual(10_000);

      // Early limit stop reads far fewer pages than full scan.
      reads = 0;
      const firstTwo = db.scanTable("messages", {
        columns: ["id", "session_id"],
        limit: 2,
      });
      expect(firstTwo.map((r) => r.id)).toEqual([1, 2]);
      expect(reads).toBeLessThanOrEqual(10);

      reads = 0;
      expect(db.scanTable("messages", { limit: 0 })).toEqual([]);
      expect(db.scanTable("messages", { limit: -5 })).toEqual([]);
      expect(db.scanTable("messages", { limit: Number.NaN })).toEqual([]);
      expect(reads).toBe(0);

      // Auxiliary index prefix scan returns exact rows in rowid order without overflow reads.
      reads = 0;
      const bySession = db.scanIndexPrefix(
        "messages",
        ["session_id", "seq"],
        ["sess-0250"],
        ["id", "session_id", "seq", "role"],
      );
      const idxReads = reads;
      expect(bySession).toEqual(proj);
      expect(idxReads).toBeLessThan(100);

      const bySessionSeq = db.scanIndexPrefix(
        "messages",
        ["session_id", "seq"],
        ["sess-0250", 7],
        ["id", "session_id", "seq"],
      );
      expect(bySessionSeq).toEqual([
        { id: 5008, session_id: "sess-0250", seq: 7 },
      ]);

      // Matching index with no matching rows yields [] (not null).
      expect(
        db.scanIndexPrefix("messages", ["session_id"], ["no-such-session"]),
      ).toEqual([]);

      // Unprojected scanIndexPrefix matches full scanTable row including overflow payload.
      const withPayload = db.scanIndexPrefix(
        "messages",
        ["session_id", "seq"],
        ["sess-0250", 7],
      );
      expect(withPayload).toEqual(
        db.scanTable("messages", (r) => r.id === 5008),
      );
    } finally {
      readSpy.mockRestore();
      syncBuiltinESMExports();
      db.close();
    }
  });

  it("#3 handles projected overflow tail column, empty projection, case-insensitivity, ALTER defaults, and negative rowids", () => {
    const edgeDb = nodePath.join(tmpDir, "edges.db");
    const bigBlob = "z".repeat(20_000);
    runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(edgeDb)}):
    os.remove(${JSON.stringify(edgeDb)})
db = sqlite3.connect(${JSON.stringify(edgeDb)})
db.execute("PRAGMA page_size = 4096")
db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, head_tag TEXT, huge TEXT, tail_tag TEXT)")
db.execute("INSERT INTO items (id, head_tag, huge, tail_tag) VALUES (-100, 'neg100', ?, 'end-neg100')", (${JSON.stringify(bigBlob)},))
db.execute("INSERT INTO items (id, head_tag, huge, tail_tag) VALUES (-5, 'neg5', ?, 'end-neg5')", (${JSON.stringify(bigBlob)},))
db.execute("INSERT INTO items (id, head_tag, huge, tail_tag) VALUES (0, 'zero', ?, 'end-zero')", (${JSON.stringify(bigBlob)},))
db.execute("INSERT INTO items (id, head_tag, huge, tail_tag) VALUES (1, 'one', ?, 'end-one')", (${JSON.stringify(bigBlob)},))
db.execute("ALTER TABLE items ADD COLUMN added TEXT DEFAULT 'fallback'")
db.execute("INSERT INTO items (id, head_tag, huge, tail_tag, added) VALUES (50, 'fifty', ?, 'end-50', 'custom')", (${JSON.stringify(bigBlob)},))
db.execute("CREATE TABLE wor (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID")
db.execute("CREATE INDEX idx_wor_v ON wor (v)")
db.execute("INSERT INTO wor VALUES ('a', 'val')")
db.commit()
db.close()
`);

    const db = openSqliteReadOnly(edgeDb);
    try {
      // Negative rowid binary search
      expect(db.seekRowid("items", -100, ["id", "head_tag"])).toEqual({
        id: -100,
        head_tag: "neg100",
      });
      expect(db.seekRowid("items", -5, ["id", "tail_tag"])).toEqual({
        id: -5,
        tail_tag: "end-neg5",
      });
      expect(db.seekRowid("items", 0, ["id", "added"])).toEqual({
        id: 0,
        added: "fallback",
      });
      expect(db.seekRowid("items", 50, ["id", "added"])).toEqual({
        id: 50,
        added: "custom",
      });

      // Empty projection and unknown columns
      expect(db.scanTable("items", { columns: [] })).toEqual([
        {},
        {},
        {},
        {},
        {},
      ]);
      expect(db.scanTable("items", { columns: ["ID", "nonexistent"] })).toEqual(
        [{ id: -100 }, { id: -5 }, { id: 0 }, { id: 1 }, { id: 50 }],
      );

      // WITHOUT ROWID falls back safely
      expect(db.seekRowid("wor", 1)).toBeUndefined();
      expect(db.scanIndexPrefix("wor", ["v"], ["val"])).toBeNull();
    } finally {
      db.close();
    }
  });

  it("#4 handles DESC, NULL, UTF-8 byte order, numeric affinity, and returns null for unsupported indexes", () => {
    const idxDb = nodePath.join(tmpDir, "idx_edges.db");
    runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(idxDb)}):
    os.remove(${JSON.stringify(idxDb)})
db = sqlite3.connect(${JSON.stringify(idxDb)})
db.execute("PRAGMA page_size = 1024")
db.execute("CREATE TABLE t (id INTEGER PRIMARY KEY, grp TEXT, score REAL, email TEXT COLLATE NOCASE, qcol TEXT COLLATE \\"NOCASE\\", bin TEXT COLLATE BINARY)")
db.execute("CREATE INDEX idx_grp_desc ON t (grp ASC, score DESC)")
db.execute("CREATE INDEX idx_partial ON t (grp) WHERE grp IS NOT NULL")
db.execute("CREATE INDEX idx_expr ON t (lower(grp))")
db.execute("CREATE INDEX idx_idx_collate ON t (grp COLLATE NOCASE)")
db.execute("CREATE INDEX idx_col_collate ON t (email)")
db.execute("CREATE INDEX idx_qcol_collate ON t (qcol)")
db.execute("CREATE INDEX idx_bin_collate ON t (bin COLLATE BINARY)")
db.executemany("INSERT INTO t (id, grp, score, email, qcol, bin) VALUES (?, ?, ?, ?, ?, ?)", [
    (1, None, 1.0, "A@x.com", "q1", "🎉"),
    (2, None, 2.0, "b@x.com", "q2", "\ufffd"),
    (3, "alpha", 1.0, "c@x.com", "q3", "héllo"),
    (4, "alpha", 5.0, "d@x.com", "q4", "abc"),
    (5, "alpha", 1.0, "e@x.com", "q5", "🎉"),
    (6, "beta", 3.5, "f@x.com", "q6", "xyz"),
])
db.commit()
db.close()
`);

    const db = openSqliteReadOnly(idxDb);
    try {
      // NULL prefix matches IS NULL
      expect(
        db.scanIndexPrefix("t", ["grp"], [null], ["id", "grp"]),
      ).toEqual([
        { id: 1, grp: null },
        { id: 2, grp: null },
      ]);

      // ASC/DESC composite index + integer matching REAL 1.0
      expect(
        db.scanIndexPrefix("t", ["grp", "score"], ["alpha", 1], ["id", "score"]),
      ).toEqual([
        { id: 3, score: 1 },
        { id: 5, score: 1 },
      ]);

      // UTF-8 byte order (emoji >= U+10000 sorts AFTER U+FFFD in UTF-8, unlike UTF-16)
      expect(
        db.scanIndexPrefix("t", ["bin"], ["🎉"], ["id", "bin"]),
      ).toEqual([
        { id: 1, bin: "🎉" },
        { id: 5, bin: "🎉" },
      ]);
      expect(
        db.scanIndexPrefix("t", ["bin"], ["\ufffd"], ["id", "bin"]),
      ).toEqual([{ id: 2, bin: "\ufffd" }]);

      // Unsupported / missing index cases must return null
      expect(db.scanIndexPrefix("t", ["email"], ["a@x.com"])).toBeNull();
      expect(db.scanIndexPrefix("t", ["qcol"], ["q1"])).toBeNull();
      expect(db.scanIndexPrefix("t", ["score"], [1])).toBeNull();
      expect(db.scanIndexPrefix("t", [], ["alpha"])).toBeNull();
      expect(db.scanIndexPrefix("t", ["grp"], [])).toBeNull();
      expect(db.scanIndexPrefix("t", ["grp"], ["alpha", 1])).toBeNull();
      expect(db.scanIndexPrefix("t", ["grp", "score"], ["alpha", Number.NaN])).toBeNull();
      expect(db.scanIndexPrefix("t", ["grp", "score", "email"], ["alpha"])).toBeNull();
      expect(db.scanIndexPrefix("missing", ["grp"], ["alpha"])).toBeNull();

      // Partial/expression/NOCASE indexes alone must yield null fallback.
      const onlyUnsupported = nodePath.join(tmpDir, "idx_unsupported.db");
      runPy(`import sqlite3, os
if os.path.exists(${JSON.stringify(onlyUnsupported)}):
    os.remove(${JSON.stringify(onlyUnsupported)})
db = sqlite3.connect(${JSON.stringify(onlyUnsupported)})
db.execute("CREATE TABLE u (id INTEGER PRIMARY KEY, a TEXT, b TEXT)")
db.execute("CREATE INDEX u_partial ON u (a) WHERE a IS NOT NULL")
db.execute("CREATE INDEX u_expr ON u (lower(b))")
db.execute("CREATE INDEX u_nocase ON u (b COLLATE NOCASE)")
db.execute("INSERT INTO u VALUES (1, 'x', 'y')")
db.commit()
db.close()
`);
      const udb = openSqliteReadOnly(onlyUnsupported);
      try {
        expect(udb.scanIndexPrefix("u", ["a"], ["x"])).toBeNull();
        expect(udb.scanIndexPrefix("u", ["b"], ["y"])).toBeNull();
      } finally {
        udb.close();
      }
    } finally {
      db.close();
    }
  });
});

describe.skipIf(!SKIP)("sqlite-readonly parser (skipped: no python)", () => {
  it.skip("python interpreter unavailable — SQLite fixture tests skipped", () => {
    /* noop */
  });
});
