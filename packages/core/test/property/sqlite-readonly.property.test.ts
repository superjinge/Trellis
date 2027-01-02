/**
 * Seeded fast-check differential property tests for `sqlite-readonly.ts`
 * against the host Python `sqlite3` oracle.
 */

import { describe, it, expect, afterAll } from "vitest";
import * as fc from "fast-check";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import {
  openSqliteReadOnly,
  SqliteParseError,
  scanTableSafe,
  type SqliteRow,
} from "../../src/mem/internal/sqlite-readonly.js";

const SEED = Number(process.env.FC_SEED ?? 20261231);

function findPython(): string | null {
  const candidates =
    process.platform === "win32" ? ["py", "python"] : ["python3", "python"];
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ["-c", "import sqlite3"], { stdio: "ignore" });
      return cmd;
    } catch {
      /* try next */
    }
  }
  return null;
}

const PYTHON = findPython();
const SKIP = PYTHON === null;

interface GeneratedColumn {
  name: string;
  sqlName: string;
  type: "INTEGER" | "TEXT" | "REAL" | "BLOB";
  defaultLiteral?: string;
}

interface GeneratedTable {
  name: string;
  kind:
    | "rowid"
    | "inline_ipk"
    | "table_ipk"
    | "ipk_desc"
    | "without_rowid_single"
    | "without_rowid_composite"
    | "comments_and_quotes"
    | "alter_add_col";
  columns: GeneratedColumn[];
  rows: Record<string, unknown>[];
  alterAddedCol?: { name: string; defaultVal: string | number | null };
  walOps?: (
    | { op: "insert"; row: Record<string, unknown> }
    | { op: "update"; keyCol: string; keyVal: unknown; col: string; val: unknown }
    | { op: "delete"; keyCol: string; keyVal: unknown }
  )[];
}

interface EncodedValue {
  t: "null" | "int" | "real" | "text" | "blob";
  v?: unknown;
}

function encodeValue(v: unknown): EncodedValue {
  if (v === null || v === undefined) return { t: "null" };
  if (v instanceof Uint8Array) {
    return { t: "blob", v: Buffer.from(v).toString("base64") };
  }
  if (typeof v === "string") return { t: "text", v };
  if (typeof v === "number") {
    if (Number.isInteger(v) && Object.is(v, -0)) return { t: "int", v: 0 };
    if (Number.isInteger(v)) return { t: "int", v };
    return { t: "real", v };
  }
  return { t: "null" };
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function normalizeRowForCompare(row: SqliteRow): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    const val = row[key];
    if (val instanceof Uint8Array) {
      out[key] = { __blob__: Buffer.from(val).toString("base64") };
    } else if (typeof val === "number" && Object.is(val, -0)) {
      out[key] = 0;
    } else {
      out[key] = val;
    }
  }
  return out;
}

function sortRows(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return [...rows].sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
}

interface BatchResult {
  dbPath: string;
  tables: Record<string, Record<string, unknown>[]>;
}

/** Run a Python helper that builds multiple SQLite DBs in one subprocess call
 * and returns the authoritative `SELECT *` oracle rows for every table. */
function runBatchOracle(
  dir: string,
  specs: {
    name: string;
    pageSize: number;
    walMode: boolean;
    tables: GeneratedTable[];
  }[],
): BatchResult[] {
  if (!PYTHON) throw new Error("python unavailable");
  const specFile = path.join(dir, `spec-${Date.now()}-${Math.random()}.json`);
  const outFile = `${specFile}.out.json`;
  const payload = specs.map((spec) => ({
    dbPath: path.join(dir, `${spec.name}.db`),
    pageSize: spec.pageSize,
    walMode: spec.walMode,
    tables: spec.tables.map((t) => ({
      name: t.name,
      kind: t.kind,
      columns: t.columns,
      alterAddedCol: t.alterAddedCol ?? null,
      rows: t.rows.map((r) => {
        const enc: Record<string, EncodedValue> = {};
        for (const [k, v] of Object.entries(r)) enc[k] = encodeValue(v);
        return enc;
      }),
      walOps: (t.walOps ?? []).map((op) => {
        if (op.op === "insert") {
          const enc: Record<string, EncodedValue> = {};
          for (const [k, v] of Object.entries(op.row)) enc[k] = encodeValue(v);
          return { op: "insert", row: enc };
        }
        if (op.op === "update") {
          return {
            op: "update",
            keyCol: op.keyCol,
            keyVal: encodeValue(op.keyVal),
            col: op.col,
            val: encodeValue(op.val),
          };
        }
        return {
          op: "delete",
          keyCol: op.keyCol,
          keyVal: encodeValue(op.keyVal),
        };
      }),
    })),
  }));

  fs.writeFileSync(specFile, JSON.stringify(payload), "utf8");

  const pyScript = `
import base64, json, os, sqlite3, sys

def qident(name):
    return '"' + name.replace('"', '""') + '"'

def dec(ev):
    t = ev["t"]
    if t == "null": return None
    if t == "blob": return base64.b64decode(ev["v"])
    return ev["v"]

def enc(v):
    if isinstance(v, (bytes, bytearray, memoryview)):
        return {"__blob__": base64.b64encode(bytes(v)).decode("ascii")}
    if isinstance(v, float) and v == 0.0:
        return 0
    return v

def build_create_sql(t):
    name = qident(t["name"])
    kind = t["kind"]
    cols = t["columns"]
    if kind == "inline_ipk":
        defs = [f"{qident(cols[0]['name'])} INTEGER PRIMARY KEY"] + [
            f"{qident(c['name'])} {c['type']}" for c in cols[1:]
        ]
        return f"CREATE TABLE {name} ({', '.join(defs)})"
    if kind == "table_ipk":
        defs = [f"{qident(c['name'])} {c['type']}" for c in cols]
        defs.append(f"PRIMARY KEY ({qident(cols[0]['name'])})")
        return f"CREATE TABLE {name} ({', '.join(defs)})"
    if kind == "ipk_desc":
        defs = [f"{qident(cols[0]['name'])} INTEGER PRIMARY KEY DESC"] + [
            f"{qident(c['name'])} {c['type']}" for c in cols[1:]
        ]
        return f"CREATE TABLE {name} ({', '.join(defs)})"
    if kind == "without_rowid_single":
        defs = [
            f"{qident(cols[0]['name'])} TEXT DEFAULT 'primary key'",
            f"{qident(cols[1]['name'])} TEXT PRIMARY KEY NOT NULL",
        ] + [f"{qident(c['name'])} {c['type']}" for c in cols[2:]]
        return f"CREATE TABLE {name} ({', '.join(defs)}) WITHOUT ROWID"
    if kind == "without_rowid_composite":
        # Non-prefix PK in reversed order: (col2, col0)
        defs = [f"{qident(c['name'])} {c['type']} NOT NULL" for c in cols]
        defs.append(f"PRIMARY KEY ({qident(cols[2]['name'])}, {qident(cols[0]['name'])})")
        return f"CREATE TABLE {name} ({', '.join(defs)}) WITHOUT ROWID"
    if kind == "comments_and_quotes":
        defs = [
            f"{qident(cols[0]['name'])} INTEGER PRIMARY KEY, /* block, comment (with parens) */",
            f"{qident(cols[1]['name'])} TEXT DEFAULT 'a, b (c)' -- inline comment",
        ] + [f"{qident(c['name'])} {c['type']}" for c in cols[2:]]
        return f"CREATE TABLE {name} (\\n  " + "\\n  ".join(
            [defs[0]] + [", ".join([d]) if i > 0 else d for i, d in enumerate(defs[1:])]
        ).replace("\\n  ", "\\n  ", 1) + ")"
    defs = [f"{qident(c['name'])} {c['type']}" for c in cols]
    if kind == "alter_add_col":
        defs[0] = f"{qident(cols[0]['name'])} INTEGER PRIMARY KEY"
    return f"CREATE TABLE {name} ({', '.join(defs)})"

specs = json.load(open(${JSON.stringify(specFile)}, "r", encoding="utf-8"))
results = []

for spec in specs:
    dbp = spec["dbPath"]
    if os.path.exists(dbp): os.remove(dbp)
    for suf in ("-wal", "-shm"):
        if os.path.exists(dbp + suf): os.remove(dbp + suf)
    con = sqlite3.connect(dbp)
    con.execute(f"PRAGMA page_size = {int(spec['pageSize'])}")
    if spec["walMode"]:
        con.execute("PRAGMA journal_mode = WAL")
        con.execute("PRAGMA wal_autocheckpoint = 0")

    for t in spec["tables"]:
        if t["kind"] == "comments_and_quotes":
            cols = t["columns"]
            tail = ", ".join(f"{qident(c['name'])} {c['type']}" for c in cols[2:])
            extra = f",\\n  {tail}" if tail else ""
            sql = (
                f"CREATE TABLE {qident(t['name'])} (\\n"
                f"  {qident(cols[0]['name'])} INTEGER PRIMARY KEY,\\n"
                f"  /* block, comment (with parens) */\\n"
                f"  {qident(cols[1]['name'])} TEXT DEFAULT 'a, b (c)' -- line comment\\n"
                f"{extra})"
            )
        else:
            sql = build_create_sql(t)
        con.execute(sql)
        insert_cols = [c["name"] for c in t["columns"]]
        ph = ", ".join("?" for _ in insert_cols)
        col_sql = ", ".join(qident(c) for c in insert_cols)
        for row in t["rows"]:
            vals = [dec(row[c]) for c in insert_cols]
            con.execute(f"INSERT INTO {qident(t['name'])} ({col_sql}) VALUES ({ph})", vals)
        if t["kind"] == "alter_add_col" and t["alterAddedCol"]:
            ac = t["alterAddedCol"]
            dv = ac["defaultVal"]
            if dv is None:
                dclause = "DEFAULT NULL"
            elif isinstance(dv, str):
                dclause = "DEFAULT '" + dv.replace("'", "''") + "'"
            else:
                dclause = f"DEFAULT {dv}"
            con.execute(f"ALTER TABLE {qident(t['name'])} ADD COLUMN {qident(ac['name'])} TEXT {dclause}")

    con.commit()

    if spec["walMode"]:
        for t in spec["tables"]:
            for op in t["walOps"]:
                if op["op"] == "insert":
                    cols = [c["name"] for c in t["columns"]]
                    ph = ", ".join("?" for _ in cols)
                    col_sql = ", ".join(qident(c) for c in cols)
                    vals = [dec(op["row"][c]) for c in cols]
                    con.execute(f"INSERT INTO {qident(t['name'])} ({col_sql}) VALUES ({ph})", vals)
                elif op["op"] == "update":
                    con.execute(
                        f"UPDATE {qident(t['name'])} SET {qident(op['col'])} = ? WHERE {qident(op['keyCol'])} = ?",
                        [dec(op["val"]), dec(op["keyVal"])],
                    )
                elif op["op"] == "delete":
                    con.execute(
                        f"DELETE FROM {qident(t['name'])} WHERE {qident(op['keyCol'])} = ?",
                        [dec(op["keyVal"])],
                    )
        con.commit()

    tables_out = {}
    for t in spec["tables"]:
        cur = con.execute(f"SELECT * FROM {qident(t['name'])}")
        names = [d[0] for d in cur.description]
        tables_out[t["name"]] = [
            {k: enc(v) for k, v in zip(names, r)}
            for r in cur.fetchall()
        ]
    results.append({"dbPath": dbp, "tables": tables_out})
    if spec["walMode"]:
        # Write output before os._exit(0) so WAL frames remain uncheckpointed on disk.
        with open(${JSON.stringify(outFile)}, "w", encoding="utf-8") as fh:
            json.dump(results, fh)
        os._exit(0)
    con.close()

with open(${JSON.stringify(outFile)}, "w", encoding="utf-8") as fh:
    json.dump(results, fh)
`;

  const scriptFile = `${specFile}.py`;
  fs.writeFileSync(scriptFile, pyScript, "utf8");
  execFileSync(PYTHON, [scriptFile], { stdio: "pipe" });
  const parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as BatchResult[];
  return parsed;
}

const utf8TextArb = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.constantFrom(
    "héllo 世界",
    "emoji 🎉🚀✨",
    "mix'quote''and,comma (parens)",
    "x".repeat(2600),
    "中".repeat(900),
    "",
  ),
  fc
    .integer({ min: 1200, max: 3200 })
    .chain((len) =>
      fc.constantFrom("a", "中", "🎉").map((ch) => ch.repeat(Math.ceil(len / 3))),
    ),
);

const safeIntArb = fc.oneof(
  fc.constant(0),
  fc.constant(1),
  fc.constant(-1),
  fc.integer({ min: -128, max: 127 }),
  fc.integer({ min: -32768, max: 32767 }),
  fc.integer({ min: -2_147_483_648, max: 2_147_483_647 }),
  fc.integer({ min: -9_007_199_254_740_000, max: 9_007_199_254_740_000 }),
);

const finiteRealArb = fc.double({
  noNaN: true,
  noDefaultInfinity: true,
  min: -1e50,
  max: 1e50,
});

const blobArb = fc.oneof(
  fc.uint8Array({ minLength: 0, maxLength: 80 }),
  fc.uint8Array({ minLength: 1400, maxLength: 2200 }),
);

const tableKindArb = fc.constantFrom<GeneratedTable["kind"]>(
  "rowid",
  "inline_ipk",
  "table_ipk",
  "ipk_desc",
  "without_rowid_single",
  "without_rowid_composite",
  "comments_and_quotes",
  "alter_add_col",
);

describe.skipIf(SKIP)("property: sqlite-readonly differential vs sqlite3", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-sqlite-pbt-"));

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("matches sqlite3 row-for-row across random schemas, comments, quotes, overflow, BLOBs, and ALTER TABLE", { timeout: 30_000 }, () => {
    const tableSpecArb = fc.record({
      kind: tableKindArb,
      pageSize: fc.constantFrom(1024, 4096),
      rowCount: fc.integer({ min: 0, max: 18 }),
      quotedCols: fc.boolean(),
      seedRows: fc.array(
        fc.record({
          kText: fc.string({ minLength: 1, maxLength: 20 }),
          intVal: safeIntArb,
          textVal: fc.oneof(fc.constant(null), utf8TextArb),
          realVal: fc.oneof(fc.constant(null), finiteRealArb),
          blobVal: fc.oneof(fc.constant(null), blobArb),
        }),
        { minLength: 0, maxLength: 18 },
      ),
      alterDefault: fc.oneof(
        fc.constant(null),
        fc.constant("def'b"),
        fc.constant("fallback, (x)"),
        fc.integer({ min: -50, max: 50 }),
      ),
    });

    const samples = fc
      .sample(tableSpecArb, { seed: SEED, numRuns: 24 })
      .map((cfg, idx) => {
        const useWeirdNames =
          cfg.quotedCols || cfg.kind === "comments_and_quotes";
        const c0 = useWeirdNames ? "a,b" : "id";
        const c1 = useWeirdNames ? 'c"d' : "label";
        const c2 = useWeirdNames ? "e f" : "score";
        const c3 = "data_real";
        const c4 = "data_blob";

        const columns: GeneratedColumn[] =
          cfg.kind === "without_rowid_composite"
            ? [
                { name: c0, sqlName: quoteIdent(c0), type: "TEXT" },
                { name: c1, sqlName: quoteIdent(c1), type: "TEXT" },
                { name: c2, sqlName: quoteIdent(c2), type: "INTEGER" },
              ]
            : [
                {
                  name: c0,
                  sqlName: quoteIdent(c0),
                  type:
                    cfg.kind === "without_rowid_single" ? "TEXT" : "INTEGER",
                },
                { name: c1, sqlName: quoteIdent(c1), type: "TEXT" },
                { name: c2, sqlName: quoteIdent(c2), type: "INTEGER" },
                { name: c3, sqlName: quoteIdent(c3), type: "REAL" },
                { name: c4, sqlName: quoteIdent(c4), type: "BLOB" },
              ];

        const rows = cfg.seedRows.slice(0, cfg.rowCount).map((r, i) => {
          if (cfg.kind === "without_rowid_single") {
            return {
              [c0]: r.textVal ?? `v-${i}`,
              [c1]: `pk-${i}-${r.kText}`,
              [c2]: r.intVal,
              [c3]: r.realVal,
              [c4]: r.blobVal,
            };
          }
          if (cfg.kind === "without_rowid_composite") {
            return {
              [c0]: `k-${i}-${r.kText}`,
              [c1]: r.textVal ?? `txt-${i}`,
              [c2]: i * 3 + (Math.abs(r.intVal) % 3),
            };
          }
          const isPk =
            cfg.kind === "inline_ipk" ||
            cfg.kind === "table_ipk" ||
            cfg.kind === "ipk_desc" ||
            cfg.kind === "comments_and_quotes" ||
            cfg.kind === "alter_add_col";
          return {
            [c0]: isPk ? (i === 0 ? 0 : i * 100_000 + (i % 7)) : r.intVal,
            [c1]: r.textVal,
            [c2]: r.intVal,
            [c3]: r.realVal,
            [c4]: r.blobVal,
          };
        });

        const table: GeneratedTable = {
          name: `tbl_${cfg.kind}_${idx}`,
          kind: cfg.kind,
          columns,
          rows,
          alterAddedCol:
            cfg.kind === "alter_add_col"
              ? { name: "added_col", defaultVal: cfg.alterDefault }
              : undefined,
        };
        return { pageSize: cfg.pageSize, table };
      });
    const oracleResults = runBatchOracle(
      tmpDir,
      samples.map((s, i) => ({
        name: `schema_${i}`,
        pageSize: s.pageSize,
        walMode: false,
        tables: [s.table],
      })),
    );

    samples.forEach((sample, i) => {
      const oracle = oracleResults[i];
      if (!oracle) throw new Error(`missing oracle result ${i}`);
      const db = openSqliteReadOnly(oracle.dbPath);
      try {
        expect(db.listTables().map((t) => t.name)).toContain(sample.table.name);
        const actual = db
          .scanTable(sample.table.name)
          .map(normalizeRowForCompare);
        const expected = (oracle.tables[sample.table.name] ?? []).map(
          normalizeRowForCompare,
        );
        expect(sortRows(actual), `table ${sample.table.name} (${sample.table.kind})`).toEqual(
          sortRows(expected),
        );

        // Projected scanTable and limit must match unprojected scanTable identically.
        const fullRows = db.scanTable(sample.table.name);
        const colNames = sample.table.columns.map((c) => c.name);
        const subset = colNames.filter((_, colIdx) => (i + colIdx) % 2 === 0);
        const projected = db
          .scanTable(sample.table.name, { columns: subset })
          .map(normalizeRowForCompare);
        const expectedProjected = fullRows.map((row) => {
          const picked: SqliteRow = {};
          for (const col of subset) {
            if (col in row) picked[col] = row[col];
          }
          return normalizeRowForCompare(picked);
        });
        expect(
          sortRows(projected),
          `projected ${sample.table.name}`,
        ).toEqual(sortRows(expectedProjected));

        const limit = Math.max(0, fullRows.length - 1);
        expect(
          db
            .scanTable(sample.table.name, { limit })
            .map(normalizeRowForCompare),
        ).toEqual(fullRows.slice(0, limit).map(normalizeRowForCompare));

        // seekRowid must agree with full scanTable on IPK tables and return undefined on WITHOUT ROWID.
        const isWithoutRowid =
          sample.table.kind === "without_rowid_single" ||
          sample.table.kind === "without_rowid_composite";
        const isIpkAlias =
          sample.table.kind === "inline_ipk" ||
          sample.table.kind === "table_ipk" ||
          sample.table.kind === "comments_and_quotes" ||
          sample.table.kind === "alter_add_col";
        if (isWithoutRowid) {
          expect(db.seekRowid(sample.table.name, 1)).toBeUndefined();
        } else if (isIpkAlias && fullRows.length > 0) {
          const pkCol = colNames[0];
          for (const row of fullRows) {
            const pkVal = pkCol ? row[pkCol] : undefined;
            if (typeof pkVal !== "number" || !Number.isSafeInteger(pkVal)) {
              continue;
            }
            const sought = db.seekRowid(sample.table.name, pkVal);
            expect(
              sought ? normalizeRowForCompare(sought) : undefined,
              `seekRowid ${sample.table.name}:${pkVal}`,
            ).toEqual(normalizeRowForCompare(row));
            const soughtProj = db.seekRowid(sample.table.name, pkVal, subset);
            const expectedRowProj: SqliteRow = {};
            for (const col of subset) {
              if (col in row) expectedRowProj[col] = row[col];
            }
            expect(
              soughtProj ? normalizeRowForCompare(soughtProj) : undefined,
            ).toEqual(normalizeRowForCompare(expectedRowProj));
          }
          expect(db.seekRowid(sample.table.name, 999_999_999)).toBeUndefined();
        }
      } finally {
        db.close();
      }
    });
  });

  it("matches full scanTable identically for scanIndexPrefix across random ASC/DESC, NULL, UTF-8, numeric, and overflow rows", { timeout: 30_000 }, () => {
    const rowArb = fc.record({
      kText: fc.oneof(
        fc.constant(null),
        fc.constantFrom("a", "b", "alpha", "beta", "héllo", "🎉", "\ufffd", ""),
      ),
      kInt: fc.oneof(fc.constant(null), fc.integer({ min: -5, max: 5 })),
      big: fc.oneof(fc.constant("short"), fc.constant("z".repeat(2500))),
    });
    const samples = fc.sample(
      fc.record({
        descSecond: fc.boolean(),
        rows: fc.array(rowArb, { minLength: 5, maxLength: 60 }),
      }),
      { seed: SEED + 3, numRuns: 10 },
    );

    const scriptLines: string[] = [];
    const dbPaths: string[] = [];
    samples.forEach((s, idx) => {
      const target = path.join(tmpDir, `idx_pbt_${idx}.db`);
      dbPaths.push(target);
      const order = s.descSecond ? "DESC" : "ASC";
      scriptLines.push(`
db = sqlite3.connect(${JSON.stringify(target)})
db.execute("PRAGMA page_size = 1024")
db.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, k_text TEXT, k_int INTEGER, payload TEXT)")
db.execute("CREATE INDEX idx_k ON items (k_text ASC, k_int ${order})")
db.executemany("INSERT INTO items (id, k_text, k_int, payload) VALUES (?, ?, ?, ?)", json.loads(${JSON.stringify(
        JSON.stringify(
          s.rows.map((r, rIdx) => [rIdx + 1, r.kText, r.kInt, r.big]),
        ),
      )}))
db.commit()
db.close()
`);
    });
    const pyScript = `import json, sqlite3\n${scriptLines.join("\n")}`;
    const pyFile = path.join(tmpDir, "idx_pbt.py");
    fs.writeFileSync(pyFile, pyScript, "utf8");
    if (!PYTHON) throw new Error("python unavailable");
    execFileSync(PYTHON, [pyFile], { stdio: "pipe" });

    samples.forEach((s, idx) => {
      const target = dbPaths[idx];
      if (!target) throw new Error("missing db path");
      const db = openSqliteReadOnly(target);
      try {
        const all = db.scanTable("items");
        const kTextQueries: (string | null)[] = [
          null,
          "a",
          "alpha",
          "héllo",
          "🎉",
          "\ufffd",
          "missing",
        ];
        for (const qt of kTextQueries) {
          const viaIdx = db.scanIndexPrefix("items", ["k_text"], [qt]);
          expect(viaIdx).not.toBeNull();
          const expected = all.filter((r) => r.k_text === qt);
          expect(viaIdx, `idx_pbt_${idx} k_text=${String(qt)}`).toEqual(
            expected,
          );

          const viaIdxProj = db.scanIndexPrefix(
            "items",
            ["k_text", "k_int"],
            [qt],
            ["id", "k_text"],
          );
          expect(viaIdxProj).toEqual(
            expected.map((r) => ({ id: r.id, k_text: r.k_text })),
          );

          for (const qi of [null, -5, 0, 3]) {
            const viaBoth = db.scanIndexPrefix(
              "items",
              ["k_text", "k_int"],
              [qt, qi],
            );
            expect(viaBoth).toEqual(
              all.filter((r) => r.k_text === qt && r.k_int === qi),
            );
          }
        }
      } finally {
        db.close();
      }
    });
  });

  it("matches sqlite3 after random WAL INSERT/UPDATE/DELETE sequences", { timeout: 30_000 }, () => {
    const walScenarioArb = fc.record({
      initialCount: fc.integer({ min: 2, max: 10 }),
      updates: fc.array(
        fc.record({
          idx: fc.integer({ min: 0, max: 9 }),
          newText: utf8TextArb,
          newInt: safeIntArb,
        }),
        { minLength: 1, maxLength: 6 },
      ),
      deletes: fc.array(fc.integer({ min: 0, max: 9 }), {
        minLength: 0,
        maxLength: 4,
      }),
      inserts: fc.array(
        fc.record({ text: utf8TextArb, num: safeIntArb }),
        { minLength: 1, maxLength: 4 },
      ),
    });

    const samples = fc.sample(walScenarioArb, { seed: SEED + 1, numRuns: 10 });
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      if (!s) continue;
      const columns: GeneratedColumn[] = [
        { name: "id", sqlName: '"id"', type: "INTEGER" },
        { name: "body", sqlName: '"body"', type: "TEXT" },
        { name: "score", sqlName: '"score"', type: "INTEGER" },
      ];
      const rows = Array.from({ length: s.initialCount }, (_, k) => ({
        id: k + 1,
        body: `init-${k}`,
        score: k * 10,
      }));
      const walOps: NonNullable<GeneratedTable["walOps"]> = [];
      for (const upd of s.updates) {
        const keyVal = (upd.idx % s.initialCount) + 1;
        walOps.push({
          op: "update",
          keyCol: "id",
          keyVal,
          col: "body",
          val: upd.newText,
        });
        walOps.push({
          op: "update",
          keyCol: "id",
          keyVal,
          col: "score",
          val: upd.newInt,
        });
      }
      for (const del of s.deletes) {
        walOps.push({
          op: "delete",
          keyCol: "id",
          keyVal: (del % s.initialCount) + 1,
        });
      }
      s.inserts.forEach((ins, j) => {
        walOps.push({
          op: "insert",
          row: {
            id: 100 + j,
            body: ins.text,
            score: ins.num,
          },
        });
      });

      const [oracle] = runBatchOracle(tmpDir, [
        {
          name: `wal_${i}`,
          pageSize: 1024,
          walMode: true,
          tables: [
            {
              name: "events",
              kind: "table_ipk",
              columns,
              rows,
              walOps,
            },
          ],
        },
      ]);
      if (!oracle) throw new Error("missing wal oracle");
      const db = openSqliteReadOnly(oracle.dbPath);
      try {
        const actual = db.scanTable("events").map(normalizeRowForCompare);
        const expected = (oracle.tables.events ?? []).map(
          normalizeRowForCompare,
        );
        expect(sortRows(actual), `wal_${i}`).toEqual(sortRows(expected));
        for (const row of expected) {
          const id = row.id;
          if (typeof id === "number" && Number.isSafeInteger(id)) {
            const sought = db.seekRowid("events", id);
            expect(sought ? normalizeRowForCompare(sought) : undefined).toEqual(
              row,
            );
          }
        }
      } finally {
        db.close();
      }
    }
  });

  it("never throws non-SqliteParseError or hangs on corrupted database bytes", { timeout: 30_000 }, () => {
    const [seedDb] = runBatchOracle(tmpDir, [
      {
        name: "fuzz_base",
        pageSize: 1024,
        walMode: false,
        tables: [
          {
            name: "t",
            kind: "inline_ipk",
            columns: [
              { name: "id", sqlName: '"id"', type: "INTEGER" },
              { name: "v", sqlName: '"v"', type: "TEXT" },
              { name: "b", sqlName: '"b"', type: "BLOB" },
            ],
            rows: [
              { id: 1, v: "hello 世界 🎉", b: new Uint8Array([1, 2, 3, 4]) },
              { id: 2, v: "z".repeat(1500), b: new Uint8Array([9, 8, 7]) },
            ],
          },
        ],
      },
    ]);
    if (!seedDb) throw new Error("missing fuzz_base");
    const baseBytes = fs.readFileSync(seedDb.dbPath);

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            offset: fc.integer({ min: 0, max: baseBytes.length - 1 }),
            val: fc.integer({ min: 0, max: 255 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.option(fc.integer({ min: 0, max: baseBytes.length }), {
          nil: undefined,
        }),
        (mutations, truncateLen) => {
          const mutated = Buffer.from(baseBytes);
          for (const m of mutations) mutated[m.offset] = m.val;
          const finalBytes =
            truncateLen !== undefined
              ? mutated.subarray(0, truncateLen)
              : mutated;
          const target = path.join(tmpDir, "fuzz_target.db");
          fs.writeFileSync(target, finalBytes);

          // scanTableSafe must never throw.
          const safeRows = scanTableSafe(target, "t");
          expect(Array.isArray(safeRows)).toBe(true);

          try {
            const db = openSqliteReadOnly(target);
            try {
              db.listTables();
              db.scanTable("t");
              db.scanTable("t", { columns: ["id", "v"], limit: 1 });
              db.seekRowid("t", 1, ["id"]);
              db.scanIndexPrefix("t", ["id"], [1], ["id"]);
            } finally {
              db.close();
            }
          } catch (error) {
            expect(error).toBeInstanceOf(SqliteParseError);
          }
        },
      ),
      { seed: SEED + 2, numRuns: 50 },
    );
  });
});
