/**
 * Seeded fast-check differential property tests verifying exact byte-for-byte
 * equivalence and UTF-8 maximality across Trellis's JS/TS/Python `truncateUtf8`
 * implementations.
 */

import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import ts from "typescript";

const SEED = Number(process.env.FC_SEED ?? 20261231);
const REPO_ROOT = path.resolve(__dirname, "../../../..");

type TruncateFn = (buf: Buffer, cap: number) => Buffer;

function loadFunctionFromTemplate(
  relPath: string,
  startMarker: string,
  endMarker: string,
  returnExpr: string,
  isTs: boolean,
): TruncateFn {
  const source = fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker, startIdx);
  if (startIdx < 0 || endIdx < 0) {
    throw new Error(`Could not locate markers in ${relPath}`);
  }
  const snippet = source.slice(startIdx, endIdx);
  const jsCode = isTs
    ? ts.transpileModule(snippet, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText
    : snippet;
  const factory = new Function("Buffer", `${jsCode}\nreturn ${returnExpr};`) as (
    bufCtor: typeof Buffer,
  ) => TruncateFn;
  return factory(Buffer);
}

const opencodeTruncate = loadFunctionFromTemplate(
  "packages/cli/src/templates/opencode/lib/trellis-context.js",
  "function truncateUtf8(buf, cap) {",
  "function stripInlineComment(",
  "truncateUtf8",
  false,
);

const piTruncate = loadFunctionFromTemplate(
  "packages/cli/src/templates/pi/extensions/trellis/index.ts.txt",
  "function truncateUtf8(buf: Buffer, cap: number): Buffer {",
  "function stripInlineComment(",
  "truncateUtf8",
  true,
);

const ompTruncate = loadFunctionFromTemplate(
  "packages/cli/src/templates/omp/extensions/trellis/index.ts.txt",
  "function utf8Status(",
  "function isUtf8(",
  "truncateUtf8",
  true,
);

const strictDecoder = new TextDecoder("utf-8", { fatal: true });

function isValidUtf8Strict(buf: Uint8Array): boolean {
  try {
    strictDecoder.decode(buf);
    return true;
  } catch {
    return false;
  }
}

function findPython(): string | null {
  for (const cmd of process.platform === "win32" ? ["py", "python"] : ["python3", "python"]) {
    try {
      execFileSync(cmd, ["--version"], { stdio: "ignore" });
      return cmd;
    } catch {
      /* try next */
    }
  }
  return null;
}

const PYTHON = findPython();

describe("property: UTF-8 truncation maximality & cross-runtime parity", () => {
  const unicodeArb = fc.oneof(
    fc.string({ maxLength: 80 }),
    fc
      .array(
        fc.constantFrom(
          "a",
          "é",
          "ß",
          "Ж",
          "中",
          "日",
          "€",
          "🎉",
          "🚀",
          "👨‍👩‍👧‍👦",
          "\n",
          "x",
        ),
        { minLength: 0, maxLength: 50 },
      )
      .map((parts) => parts.join("")),
  );

  const capArb = fc.integer({ min: -5, max: 160 });

  it("satisfies bound, prefix, strict validity, maximality, idempotency, and JS/Pi/OMP parity", () => {
    fc.assert(
      fc.property(unicodeArb, capArb, (text, cap) => {
        const input = Buffer.from(text, "utf8");
        const rOpenCode = opencodeTruncate(input, cap);
        const rPi = piTruncate(input, cap);
        const rOmp = ompTruncate(input, cap);

        // Exact cross-runtime byte equivalence.
        expect(rPi.equals(rOpenCode)).toBe(true);
        expect(rOmp.equals(rOpenCode)).toBe(true);

        if (cap <= 0 || input.length <= cap) {
          expect(rOpenCode.equals(input)).toBe(true);
          return;
        }

        // Bound + byte-prefix + strict UTF-8 validity.
        expect(rOpenCode.length).toBeLessThanOrEqual(cap);
        expect(input.subarray(0, rOpenCode.length).equals(rOpenCode)).toBe(true);
        expect(isValidUtf8Strict(rOpenCode)).toBe(true);

        // Maximality: no longer valid UTF-8 prefix exists within `cap`.
        for (let k = rOpenCode.length + 1; k <= cap; k++) {
          expect(isValidUtf8Strict(input.subarray(0, k))).toBe(false);
        }

        // Idempotency.
        expect(opencodeTruncate(rOpenCode, cap).equals(rOpenCode)).toBe(true);
      }),
      { seed: SEED, numRuns: 300 },
    );
  });

  it.skipIf(!PYTHON)("matches Python shared-hooks truncate_utf8 byte-for-byte", () => {
    if (!PYTHON) return;
    const cases = fc
      .sample(fc.tuple(unicodeArb, capArb), { seed: SEED + 1, numRuns: 150 })
      .map(([text, cap]) => ({
        hex: Buffer.from(text, "utf8").toString("hex"),
        cap,
      }));

    const pyHookPath = path.join(
      REPO_ROOT,
      "packages/cli/src/templates/shared-hooks/inject-subagent-context.py",
    );
    const pyScript = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("inj", ${JSON.stringify(pyHookPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
cases = json.load(sys.stdin)
out = [mod.truncate_utf8(bytes.fromhex(c["hex"]), c["cap"]).hex() for c in cases]
print(json.dumps(out))
`;
    const rawOut = execFileSync(PYTHON, ["-c", pyScript], {
      input: JSON.stringify(cases),
      encoding: "utf8",
    });
    const pyResults = JSON.parse(rawOut) as string[];
    cases.forEach((c, idx) => {
      const buf = Buffer.from(c.hex, "hex");
      const jsHex = opencodeTruncate(buf, c.cap).toString("hex");
      const piHex = piTruncate(buf, c.cap).toString("hex");
      const ompHex = ompTruncate(buf, c.cap).toString("hex");
      expect(pyResults[idx], `case ${idx} cap=${c.cap}`).toBe(jsHex);
      expect(piHex).toBe(jsHex);
      expect(ompHex).toBe(jsHex);
    });
  });
});
