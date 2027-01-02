/**
 * Pure-function unit tests for the mem retrieval primitives.
 *
 * These helpers don't touch the filesystem; strings / objects in, strings /
 * objects out. Migrated from the CLI `mem-helpers` suite when the logic moved
 * into `@mindfoldhq/trellis-core/mem`.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import fc from "fast-check";
import { afterEach, describe, it, expect } from "vitest";

import { isBootstrapTurn, stripInjectionTags } from "../../src/mem/dialogue.js";
import { inRange, inRangeOverlap, sameProject } from "../../src/mem/filter.js";
import {
  fileMayContainAllTokens,
  filesMayContainAllTokens,
  readJsonl,
  readJsonlFiltered,
  readJsonlTail,
} from "../../src/mem/internal/jsonl.js";
import {
  chunkAround,
  relevanceScore,
  searchInDialogue,
} from "../../src/mem/search.js";
import type { MemFilter } from "../../src/mem/types.js";

const FC_SEED = Number(process.env.FC_SEED ?? 20261231);

const LEGACY_INJECTION_TAGS: readonly string[] = [
  "system-reminder",
  "task-status",
  "ready",
  "current-state",
  "workflow",
  "workflow-state",
  "guidelines",
  "instructions",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "local-command-stderr",
  "permissions instructions",
  "collaboration_mode",
  "environment_context",
  "auto_compact_summary",
  "user_instructions",
];

function legacyStripInjectionTags(text: string): string {
  let out = text;
  for (const tag of LEGACY_INJECTION_TAGS) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(
      new RegExp(`<${escaped}[^>]*>[\\s\\S]*?</${escaped}>`, "gi"),
      "",
    );
  }
  out = out.replace(
    /^# AGENTS\.md instructions for[\s\S]*?(?=\n\n[A-Z一-龥]|$)/m,
    "",
  );
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-mem-jsonl-"));
  tempDirs.push(dir);
  return dir;
}

function writeTempFile(name: string, content: string | Buffer): string {
  const filePath = path.join(makeTempDir(), name);
  fs.writeFileSync(filePath, content);
  return filePath;
}

function unicodeEscapeAllOrSome(input: string, mask: boolean[]): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (mask[i % mask.length] && code < 0x80) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += input[i];
    }
  }
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// relevanceScore
// =============================================================================

describe("relevanceScore", () => {
  it("returns 0 when totalTurns is 0 (avoids divide-by-zero)", () => {
    expect(
      relevanceScore({
        count: 0,
        userCount: 0,
        asstCount: 0,
        totalTurns: 0,
        excerpts: [],
      }),
    ).toBe(0);
  });

  it("weights user hits ×3 vs assistant hits ×1", () => {
    const userOnly = relevanceScore({
      count: 1,
      userCount: 1,
      asstCount: 0,
      totalTurns: 10,
      excerpts: [],
    });
    const asstOnly = relevanceScore({
      count: 3,
      userCount: 0,
      asstCount: 3,
      totalTurns: 10,
      excerpts: [],
    });
    expect(userOnly).toBeCloseTo(0.3);
    expect(asstOnly).toBeCloseTo(0.3);
    const oneUser = relevanceScore({
      count: 1,
      userCount: 1,
      asstCount: 0,
      totalTurns: 10,
      excerpts: [],
    });
    const oneAsst = relevanceScore({
      count: 1,
      userCount: 0,
      asstCount: 1,
      totalTurns: 10,
      excerpts: [],
    });
    expect(oneUser).toBeGreaterThan(oneAsst);
  });

  it("normalizes by totalTurns so a tight short session beats a sprawling long one", () => {
    const tight = relevanceScore({
      count: 18,
      userCount: 18,
      asstCount: 0,
      totalTurns: 30,
      excerpts: [],
    });
    const sprawling = relevanceScore({
      count: 58,
      userCount: 58,
      asstCount: 0,
      totalTurns: 200,
      excerpts: [],
    });
    expect(tight).toBeGreaterThan(sprawling);
  });
});

// =============================================================================
// inRange / inRangeOverlap
// =============================================================================

describe("inRange", () => {
  const f: MemFilter = {
    since: new Date("2026-04-01"),
    until: new Date("2026-04-30T23:59:59.999Z"),
  };

  it("returns true when iso is undefined (no timestamp = don't filter)", () => {
    expect(inRange(undefined, f)).toBe(true);
  });

  it("includes timestamps inside the range", () => {
    expect(inRange("2026-04-15T12:00:00Z", f)).toBe(true);
  });

  it("excludes timestamps before since", () => {
    expect(inRange("2026-03-31T23:59:59Z", f)).toBe(false);
  });

  it("includes the last instant of until-day (end-of-day inclusive)", () => {
    expect(inRange("2026-04-30T23:59:59.500Z", f)).toBe(true);
  });

  it("returns true for unparseable iso strings (don't drop on parse error)", () => {
    expect(inRange("not-a-date", f)).toBe(true);
  });
});

describe("inRangeOverlap", () => {
  it("returns true when both endpoints are undefined (no filter applied)", () => {
    const f: MemFilter = { since: new Date("2026-05-01") };
    expect(inRangeOverlap(undefined, undefined, f)).toBe(true);
  });

  it("falls back to single-point semantics when only end is set", () => {
    const f: MemFilter = { since: new Date("2026-05-01") };
    expect(inRangeOverlap(undefined, "2026-04-01T00:00:00Z", f)).toBe(false);
    expect(inRangeOverlap(undefined, "2026-05-15T00:00:00Z", f)).toBe(true);
  });

  it("falls back to single-point semantics when only start is set", () => {
    const f: MemFilter = { until: new Date("2026-05-31T23:59:59.999Z") };
    expect(inRangeOverlap("2026-06-01T00:00:00Z", undefined, f)).toBe(false);
    expect(inRangeOverlap("2026-05-15T00:00:00Z", undefined, f)).toBe(true);
  });

  it("includes intervals that cross the left bound", () => {
    const f: MemFilter = { since: new Date("2026-05-01") };
    expect(
      inRangeOverlap("2026-04-25T00:00:00Z", "2026-05-05T00:00:00Z", f),
    ).toBe(true);
  });

  it("includes intervals that cross the right bound", () => {
    const f: MemFilter = { until: new Date("2026-05-31T23:59:59.999Z") };
    expect(
      inRangeOverlap("2026-05-25T00:00:00Z", "2026-06-05T00:00:00Z", f),
    ).toBe(true);
  });

  it("excludes intervals entirely before the window", () => {
    const f: MemFilter = { since: new Date("2026-05-01") };
    expect(
      inRangeOverlap("2026-04-01T00:00:00Z", "2026-04-05T00:00:00Z", f),
    ).toBe(false);
  });

  it("excludes intervals entirely after the window", () => {
    const f: MemFilter = { until: new Date("2026-05-31T23:59:59.999Z") };
    expect(
      inRangeOverlap("2026-06-01T00:00:00Z", "2026-06-05T00:00:00Z", f),
    ).toBe(false);
  });

  it("includes intervals fully embedded in the window", () => {
    const f: MemFilter = {
      since: new Date("2026-05-01"),
      until: new Date("2026-05-20T23:59:59.999Z"),
    };
    expect(
      inRangeOverlap("2026-05-10T00:00:00Z", "2026-05-12T00:00:00Z", f),
    ).toBe(true);
  });
});

// =============================================================================
// sameProject
// =============================================================================

describe("sameProject", () => {
  it("returns true when target is undefined (no scoping = match all)", () => {
    expect(sameProject("/anything", undefined)).toBe(true);
  });

  it("returns false when sessionCwd is undefined but target is set", () => {
    expect(sameProject(undefined, "/repo")).toBe(false);
  });

  it("returns true for exact path match", () => {
    expect(sameProject("/Users/me/repo", "/Users/me/repo")).toBe(true);
  });

  it("returns true when sessionCwd is a subdirectory of target", () => {
    expect(sameProject("/Users/me/repo/src", "/Users/me/repo")).toBe(true);
  });

  it("returns false for sibling paths sharing a prefix", () => {
    expect(sameProject("/Users/me/repo2", "/Users/me/repo")).toBe(false);
  });
});

// =============================================================================
// isBootstrapTurn
// =============================================================================

describe("isBootstrapTurn", () => {
  it("flags AGENTS.md preamble turns", () => {
    expect(
      isBootstrapTurn("# AGENTS.md instructions for /repo\n\nblah", 200),
    ).toBe(true);
  });

  it("flags large INSTRUCTIONS-only turns (Codex's first user message)", () => {
    expect(
      isBootstrapTurn("<INSTRUCTIONS>\nblah blah blah\n</INSTRUCTIONS>", 5000),
    ).toBe(true);
  });

  it("does NOT flag short turns even if they start with INSTRUCTIONS", () => {
    expect(isBootstrapTurn("<INSTRUCTIONS>fine</INSTRUCTIONS>", 100)).toBe(
      false,
    );
  });

  it("does NOT flag a normal user turn", () => {
    expect(isBootstrapTurn("hey can you help me debug this", 30)).toBe(false);
  });
});

// =============================================================================
// stripInjectionTags
// =============================================================================

describe("stripInjectionTags", () => {
  it("removes <system-reminder>...</system-reminder> blocks", () => {
    const out = stripInjectionTags(
      "before<system-reminder>secret</system-reminder>after",
    );
    expect(out).toBe("beforeafter");
  });

  it("strips multiple known injection tags case-insensitively", () => {
    const out = stripInjectionTags(
      "x<INSTRUCTIONS>foo</INSTRUCTIONS>y<workflow-state>bar</workflow-state>z",
    );
    expect(out).toBe("xyz");
  });

  it("strips AGENTS.md preamble up to the first natural paragraph", () => {
    const out = stripInjectionTags(
      "# AGENTS.md instructions for /repo\nrules rules rules\n\nReal user content here.",
    );
    expect(out).toContain("Real user content here.");
    expect(out).not.toContain("AGENTS.md");
  });

  it("preserves regular text without injection tags", () => {
    const text = "hello, this is a normal user turn about <regular> markdown";
    expect(stripInjectionTags(text)).toBe(text);
  });

  it("collapses runs of 3+ newlines to exactly 2 (paragraph break)", () => {
    const out = stripInjectionTags("a\n\n\n\nb");
    expect(out).toBe("a\n\nb");
  });
});

// =============================================================================
// chunkAround
// =============================================================================

describe("chunkAround", () => {
  it("returns the paragraph containing the hit (paragraph-aligned chunk)", () => {
    const text = "para A\n\npara B with hit\n\npara C";
    const hitIdx = text.indexOf("hit");
    const r = chunkAround(text, hitIdx, 400);
    expect(text.slice(r.start, r.end)).toBe("para B with hit");
    expect(r.truncated).toBe(false);
  });

  it("returns the full text when there are no paragraph breaks", () => {
    const text = "single paragraph with the hit inside it";
    const hitIdx = text.indexOf("hit");
    const r = chunkAround(text, hitIdx, 400);
    expect(r.start).toBe(0);
    expect(r.end).toBe(text.length);
  });

  it("falls back to a centered window when paragraph exceeds maxChars", () => {
    const huge = "x".repeat(1000) + "HIT" + "x".repeat(1000);
    const hitIdx = huge.indexOf("HIT");
    const r = chunkAround(huge, hitIdx, 100);
    expect(r.truncated).toBe(true);
    expect(r.end - r.start).toBeLessThanOrEqual(100);
    expect(hitIdx).toBeGreaterThanOrEqual(r.start);
    expect(hitIdx).toBeLessThan(r.end);
  });
});

// =============================================================================
// searchInDialogue
// =============================================================================

describe("searchInDialogue", () => {
  it("returns zero hits and empty excerpts on empty keyword", () => {
    const turns = [{ role: "user" as const, text: "hello world" }];
    const r = searchInDialogue(turns, "");
    expect(r.count).toBe(0);
    expect(r.excerpts).toEqual([]);
    expect(r.totalTurns).toBe(1);
  });

  it("counts case-insensitive substring matches across user and assistant", () => {
    const turns = [
      { role: "user" as const, text: "I want to discuss MEMORY usage" },
      { role: "assistant" as const, text: "Memory is allocated on heap." },
      { role: "user" as const, text: "no relevant content here" },
    ];
    const r = searchInDialogue(turns, "memory");
    expect(r.userCount).toBe(1);
    expect(r.asstCount).toBe(1);
    expect(r.count).toBe(2);
  });

  it("requires AND of all whitespace-split tokens (multi-token AND grep)", () => {
    const turns = [
      { role: "user" as const, text: "memory leak in heap allocator" },
      { role: "user" as const, text: "memory only, no other word" },
      { role: "user" as const, text: "kombucha only, off-topic" },
    ];
    const r = searchInDialogue(turns, "memory leak");
    expect(r.count).toBe(2);
    expect(r.userCount).toBe(2);
  });

  it("places user excerpts before assistant excerpts (user intent ranks higher)", () => {
    const turns = [
      { role: "assistant" as const, text: "FOO appears here" },
      { role: "user" as const, text: "FOO appears here too" },
    ];
    const r = searchInDialogue(turns, "FOO");
    expect(r.excerpts.length).toBeGreaterThan(0);
    expect(r.excerpts[0]?.role).toBe("user");
  });

  it("caps excerpts at maxExcerpts", () => {
    const turns = Array.from({ length: 10 }, (_, i) => ({
      role: "user" as const,
      text: `turn ${i} contains FOO`,
    }));
    const r = searchInDialogue(turns, "FOO", 3);
    expect(r.excerpts.length).toBeLessThanOrEqual(3);
  });
});

// =============================================================================
// stripInjectionTags differential parity (unit + fast-check)
// =============================================================================

describe("stripInjectionTags differential parity", () => {
  it("matches legacy output byte-for-byte on adversarial nesting, overlap, stitching, and terminators", () => {
    const cases = [
      "",
      "   \n\n\n  ",
      "Use Array<string> and Map<number, boolean> in docs",
      "<div>ordinary html</div>",
      "<task-status><system-reminder>A</task-status>B</system-reminder>",
      '<task-status x="<ready>">a</ready>b</task-status>',
      "<task-status x='<ready>z</task-status>'>y</ready>",
      "<workflow-state>hi</workflow-state>",
      "<workflow-state>hi</workflow></workflow-state>",
      "<system-reminder>a</sys<ready>x</ready>tem-reminder>",
      "# AGENTS.<ready>x</ready>md instructions for /repo\nkeep line\n\nNext",
      "# AGENTS.md instructions for /repo\r\nWindows line\r\n\r\nNext",
      "# AGENTS.md instructions for /repo\u2028After sep\n\n中文段落",
      "<permissions instructions>codex rule</permissions instructions>ok",
      "<system-reminder>one<system-reminder>two</system-reminder>three",
      "a < b <system-reminder>secret</system-reminder> c > d",
      "<ready>unclosed",
      "pre\n# AGENTS.md instructions for /a\nbody\n\n\n\n中文",
      "<task-status>a<ready attr='</task-status>'>b</ready>c</task-status>",
      "<task-status>a<ready attr='</task-status>'>b</ready>",
    ];
    for (const input of cases) {
      expect(stripInjectionTags(input)).toBe(legacyStripInjectionTags(input));
    }
  });

  it("matches legacy output across 500 fast-check adversarial tag strings", () => {
    const atom = fc.oneof(
      fc.constantFrom(
        ...LEGACY_INJECTION_TAGS.flatMap((t) => [
          `<${t}>`,
          `<${t.toUpperCase()} attr="v">`,
          `</${t}>`,
          `</${t.toUpperCase()}>`,
        ]),
      ),
      fc.constantFrom(
        "<",
        ">",
        "</",
        "<div>",
        "</div>",
        "# AGENTS.md instructions for /repo",
        "# AGENTS.",
        "md instructions for /r",
        "\n",
        "\n\n",
        "\n\n\n",
        "\r\n",
        "\u2028",
        "中文",
        "plain ",
        "x='",
        "'",
      ),
      fc.string({ maxLength: 12 }),
    );
    fc.assert(
      fc.property(fc.array(atom, { maxLength: 24 }), (parts) => {
        const input = parts.join("");
        expect(stripInjectionTags(input)).toBe(legacyStripInjectionTags(input));
      }),
      { seed: FC_SEED, numRuns: 500 },
    );
  });
});

// =============================================================================
// readJsonlTail
// =============================================================================

describe("readJsonlTail", () => {
  it("returns cleanly for missing, empty, or non-positive maxScanBytes files", () => {
    const seen: unknown[] = [];
    readJsonlTail(path.join(makeTempDir(), "missing.jsonl"), (o) => {
      seen.push(o);
    });
    const empty = writeTempFile("empty.jsonl", "");
    readJsonlTail(empty, (o) => {
      seen.push(o);
    });
    const nonEmpty = writeTempFile("one.jsonl", '{"a":1}\n');
    readJsonlTail(
      nonEmpty,
      (o) => {
        seen.push(o);
      },
      0,
    );
    expect(seen).toEqual([]);
  });

  it("reads lines in reverse order, skips bad/non-object lines, handles missing trailing newline, and stops on 'stop'", () => {
    const file = writeTempFile(
      "tail.jsonl",
      [
        '{"i":0}',
        "not json",
        "[1,2,3]",
        "",
        '{"i":1}',
        '{"i":2,"bad":',
        '{"i":3}',
      ].join("\n"),
    );
    const all: { i: number }[] = [];
    readJsonlTail<{ i: number }>(file, (obj) => {
      all.push(obj);
    });
    expect(all).toEqual([{ i: 3 }, { i: 1 }, { i: 0 }]);

    const stopped: { i: number }[] = [];
    readJsonlTail<{ i: number }>(file, (obj) => {
      stopped.push(obj);
      if (stopped.length === 2) return "stop";
      return undefined;
    });
    expect(stopped).toEqual([{ i: 3 }, { i: 1 }]);
  });

  it("preserves UTF-8 multibyte lines crossing 64 KB window boundaries and drops partial lines at maxScanBytes floor", () => {
    const bigHead = JSON.stringify({ id: "head", pad: "x".repeat(70_000) });
    const crossLine = JSON.stringify({
      id: "cross",
      text: "你好世界🚀".repeat(500),
      pad: "a".repeat(62_000),
    });
    const tailLine = JSON.stringify({ id: "tail", emoji: "🎯中文" });
    const file = writeTempFile(
      "multi-tail.jsonl",
      `${bigHead}\n${crossLine}\n${tailLine}\n`,
    );

    const fullTail: { id: string; text?: string; emoji?: string }[] = [];
    readJsonlTail<{ id: string; text?: string; emoji?: string }>(
      file,
      (obj) => {
        fullTail.push(obj);
      },
      512 * 1024,
    );
    expect(fullTail.map((x) => x.id)).toEqual(["tail", "cross", "head"]);
    expect(fullTail[0]?.emoji).toBe("🎯中文");
    expect(fullTail[1]?.text).toBe("你好世界🚀".repeat(500));

    // Scan only the tail 10 KB — `crossLine` is truncated mid-line and must be
    // dropped even if the floor landed on an inner `{`.
    const nested = `${JSON.stringify({ id: "outer", inner: { fake: 1 }, pad: "z".repeat(15_000) })}\n${tailLine}\n`;
    const truncatedFile = writeTempFile("trunc-tail.jsonl", nested);
    const truncSeen: { id?: string }[] = [];
    readJsonlTail<{ id?: string }>(
      truncatedFile,
      (obj) => {
        truncSeen.push(obj);
      },
      1024,
    );
    expect(truncSeen).toEqual([{ id: "tail", emoji: "🎯中文" }]);
  });

  it("handles a single line larger than 64 KB within maxScanBytes", () => {
    const line = JSON.stringify({ id: "huge", data: "é🚀".repeat(25_000) });
    const file = writeTempFile("huge-single.jsonl", `${line}\n`);
    const seen: { id: string; data: string }[] = [];
    readJsonlTail<{ id: string; data: string }>(
      file,
      (obj) => {
        seen.push(obj);
      },
      256 * 1024,
    );
    expect(seen).toEqual([{ id: "huge", data: "é🚀".repeat(25_000) }]);
  });

  it("matches reversed readJsonl across fast-check Unicode JSONL arrays", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            idx: fc.integer({ min: -1000, max: 1000 }),
            text: fc.string({ maxLength: 80 }),
          }),
          { maxLength: 40 },
        ),
        fc.boolean(),
        (items, trailingNewline) => {
          const content =
            items.map((x) => JSON.stringify(x)).join("\n") +
            (trailingNewline && items.length > 0 ? "\n" : "");
          const file = writeTempFile("pbt-tail.jsonl", content);
          const forward: unknown[] = [];
          readJsonl(file, (o) => {
            forward.push(o);
          });
          const backward: unknown[] = [];
          readJsonlTail(
            file,
            (o) => {
              backward.push(o);
            },
            Math.max(1024, Buffer.byteLength(content, "utf8") + 1),
          );
          expect(backward).toEqual([...forward].reverse());
        },
      ),
      { seed: FC_SEED, numRuns: 100 },
    );
  });
});

// =============================================================================
// readJsonlFiltered
// =============================================================================

describe("readJsonlFiltered", () => {
  it("returns cleanly on missing or empty files", () => {
    const seen: unknown[] = [];
    readJsonlFiltered(
      path.join(makeTempDir(), "missing.jsonl"),
      () => true,
      (o) => {
        seen.push(o);
      },
    );
    const empty = writeTempFile("empty-filt.jsonl", "");
    readJsonlFiltered(
      empty,
      () => true,
      (o) => {
        seen.push(o);
      },
    );
    expect(seen).toEqual([]);
  });

  it("invokes predicate only on '{'-prefixed lines and skips JSON.parse when false", () => {
    const file = writeTempFile(
      "filtered.jsonl",
      [
        "",
        "preamble",
        "[1,2]",
        '{"keep":false,"bad":}',
        '{"keep":true,"v":1}',
        '{"keep":false,"v":2}',
        '{"keep":true,"v":3}',
      ].join("\n"),
    );
    const keepNeedle = Buffer.from('"keep":true');
    let predicateCalls = 0;
    const seen: { v: number }[] = [];
    readJsonlFiltered<{ v: number }>(
      file,
      (lineBuf) => {
        predicateCalls++;
        expect(lineBuf[0]).toBe(0x7b);
        return Buffer.from(lineBuf).includes(keepNeedle);
      },
      (obj) => {
        seen.push(obj);
      },
    );
    expect(predicateCalls).toBe(4);
    expect(seen).toEqual([{ keep: true, v: 1 }, { keep: true, v: 3 }]);

    const stopped: { v: number }[] = [];
    readJsonlFiltered<{ v: number }>(
      file,
      (lineBuf) => Buffer.from(lineBuf).includes(keepNeedle),
      (obj) => {
        stopped.push(obj);
        return "stop";
      },
    );
    expect(stopped).toEqual([{ keep: true, v: 1 }]);
  });

  it("reassembles multi-byte UTF-8 lines split across the 256 KB read boundary", () => {
    const CHUNK = 256 * 1024;
    const emoji = "🚀中文";
    const prefix = '{"id":1,"pad":"';
    const prefixBytes = Buffer.byteLength(prefix, "utf8");
    // Align multi-byte UTF-8 right across byte 262144 (CHUNK).
    const padLen = CHUNK - prefixBytes - 2;
    const line1 = `${prefix}${"a".repeat(padLen)}${emoji}","hit":true}`;
    const line2 = JSON.stringify({ id: 2, text: "x".repeat(300_000), hit: true });
    const file = writeTempFile("split-utf8.jsonl", `${line1}\n${line2}`);

    const hitNeedle = Buffer.from('"hit":true');
    const seen: { id: number; pad?: string; text?: string }[] = [];
    readJsonlFiltered<{ id: number; pad?: string; text?: string }>(
      file,
      (lineBuf) => Buffer.from(lineBuf).includes(hitNeedle),
      (obj) => {
        seen.push(obj);
      },
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]?.pad?.endsWith(emoji)).toBe(true);
    expect(seen[1]?.text?.length).toBe(300_000);
  });

  it("matches readJsonl + filter across fast-check Unicode JSONL payloads", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.integer({ min: 0, max: 100 }),
            tag: fc.constantFrom("alpha", "beta", "中文", "emoji🎯"),
            body: fc.string({ maxLength: 60 }),
          }),
          { maxLength: 30 },
        ),
        fc.constantFrom("alpha", "beta", "中文"),
        (items, needle) => {
          const file = writeTempFile(
            "pbt-filtered.jsonl",
            items.map((x) => JSON.stringify(x)).join("\n"),
          );
          const needleBuf = Buffer.from(needle, "utf8");
          const expected: unknown[] = [];
          readJsonl<{ id: number; tag: string; body: string }>(file, (obj) => {
            if (Buffer.from(JSON.stringify(obj), "utf8").includes(needleBuf)) {
              expected.push(obj);
            }
          });
          const actual: unknown[] = [];
          readJsonlFiltered<{ id: number; tag: string; body: string }>(
            file,
            (lineBuf) => Buffer.from(lineBuf).includes(needleBuf),
            (obj) => {
              actual.push(obj);
            },
          );
          expect(actual).toEqual(expected);
        },
      ),
      { seed: FC_SEED, numRuns: 100 },
    );
  });
});

// =============================================================================
// fileMayContainAllTokens
// =============================================================================

describe("fileMayContainAllTokens", () => {
  it("handles empty token lists, missing files, and empty files", () => {
    const missing = path.join(makeTempDir(), "nope.jsonl");
    expect(fileMayContainAllTokens(missing, [])).toBe(true);
    expect(fileMayContainAllTokens(missing, ["trellis"])).toBe(false);
    const empty = writeTempFile("empty-tok.jsonl", "");
    expect(fileMayContainAllTokens(empty, ["trellis"])).toBe(false);
  });

  it("matches ASCII case-insensitively and rejects when any token is absent", () => {
    const file = writeTempFile(
      "case.jsonl",
      '{"msg":"Discussing TrElLiS ChAnNeL design"}\n',
    );
    expect(fileMayContainAllTokens(file, ["trellis", "channel"])).toBe(true);
    expect(fileMayContainAllTokens(file, ["trellis", "zebra"])).toBe(false);
  });

  it("guarantees zero false negatives on JSON escapes, non-ASCII, and Unicode case folding", () => {
    const escapedFile = writeTempFile(
      "escaped.jsonl",
      '{"msg":"\\u0074rellis fo\\u004f \\"quoted\\" a\\\\b line1\\nline2"}\n',
    );
    expect(fileMayContainAllTokens(escapedFile, ["trellis"])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ["foo"])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ['"quoted"'])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ["a\\b"])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ["line1\nline2"])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ["a/b"])).toBe(true);
    expect(fileMayContainAllTokens(escapedFile, ["中文"])).toBe(true);

    // Unrelated \u001b control escape and literal \\u0074 still allow rejecting absent token.
    const ansiFile = writeTempFile(
      "ansi.jsonl",
      '{"msg":"\\u001b[32mok\\\\u0074rellis"}\n',
    );
    expect(fileMayContainAllTokens(ansiFile, ["zebra"])).toBe(false);

    // Odd backslash run (\\\u0074) IS an escape for 't'.
    const oddBsFile = writeTempFile(
      "odd-bs.jsonl",
      '{"msg":"\\\\\\u0074rellis"}\n',
    );
    expect(fileMayContainAllTokens(oddBsFile, ["trellis"])).toBe(true);

    // Unicode case folding: U+212A (Kelvin) -> 'k', U+0130 (İ) -> 'i\u0307'.
    const kelvinFile = writeTempFile("kelvin.jsonl", '{"msg":"300\\u212a"}\n');
    expect(fileMayContainAllTokens(kelvinFile, ["k"])).toBe(true);
    const kelvinRaw = writeTempFile("kelvin-raw.jsonl", '{"msg":"300\u212a"}\n');
    expect(fileMayContainAllTokens(kelvinRaw, ["k"])).toBe(true);
    const dottedI = writeTempFile("dotted-i.jsonl", '{"msg":"ap\u0130"}\n');
    expect(fileMayContainAllTokens(dottedI, ["api"])).toBe(true);
  });

  it("handles tokens, \\uXXXX escapes, and raw UTF-8 K split across 256 KB chunk boundaries", () => {
    const CHUNK = 256 * 1024;
    const tok = "needle";
    const splitTokContent = `${"a".repeat(CHUNK - 3)}NeEdLe${"b".repeat(100)}`;
    expect(
      fileMayContainAllTokens(writeTempFile("split-tok.jsonl", splitTokContent), [tok]),
    ).toBe(true);

    // Split "\u0074" as "\u00" | "74" across CHUNK.
    const splitEscContent = `${"a".repeat(CHUNK - 4)}\\u0074rellis${"b".repeat(100)}`;
    expect(
      fileMayContainAllTokens(writeTempFile("split-esc.jsonl", splitEscContent), [
        "trellis",
      ]),
    ).toBe(true);

    // Split raw UTF-8 bytes of U+212A (E2 84 AA) across CHUNK.
    const buf = Buffer.concat([
      Buffer.alloc(CHUNK - 1, 0x61),
      Buffer.from([0xe2, 0x84, 0xaa]),
      Buffer.alloc(100, 0x62),
    ]);
    expect(
      fileMayContainAllTokens(writeTempFile("split-kelvin.jsonl", buf), ["k"]),
    ).toBe(true);
  });

  it("never produces a false negative across 200 fast-check JSON-escaped payloads", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 16 }),
        fc.string({ maxLength: 24 }),
        fc.string({ maxLength: 24 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        fc.boolean(),
        (rawToken, before, after, escapeMask, upperCase) => {
          const placed = upperCase ? rawToken.toUpperCase() : rawToken;
          const decoded = `${before}${placed}${after}`;
          const jsonText = JSON.stringify({ msg: decoded });
          // Replace ASCII chars inside the JSON string value according to escapeMask.
          const escapedJson = jsonText.replace(
            /"msg":"(.*)"/,
            (_m, inner: string) => {
              let rewritten = "";
              let i = 0;
              while (i < inner.length) {
                if (inner[i] === "\\" && i + 1 < inner.length) {
                  rewritten += inner.slice(i, i + 2);
                  i += 2;
                  continue;
                }
                rewritten += unicodeEscapeAllOrSome(inner[i] ?? "", [
                  escapeMask[i % escapeMask.length] ?? false,
                ]);
                i++;
              }
              return `"msg":"${rewritten}"`;
            },
          );
          const file = writeTempFile("pbt-tok.jsonl", `${escapedJson}\n`);
          const tokenLower = rawToken.toLowerCase();
          if (decoded.toLowerCase().includes(tokenLower)) {
            expect(fileMayContainAllTokens(file, [tokenLower])).toBe(true);
          }
        },
      ),
      { seed: FC_SEED, numRuns: 200 },
    );
  });
});

// =============================================================================
// filesMayContainAllTokens
// =============================================================================

describe("filesMayContainAllTokens", () => {
  it("matches tokens split across files, skips missing files, and handles empty inputs", () => {
    const missing = path.join(makeTempDir(), "missing.jsonl");
    const f1 = writeTempFile("part1.jsonl", '{"msg":"Alpha only"}\n');
    const f2 = writeTempFile("part2.jsonl", '{"msg":"BeTa only"}\n');

    expect(filesMayContainAllTokens([], [])).toBe(true);
    expect(filesMayContainAllTokens([], ["alpha"])).toBe(false);
    expect(filesMayContainAllTokens([missing], ["alpha"])).toBe(false);
    expect(filesMayContainAllTokens([missing, f1, f2], ["alpha", "beta"])).toBe(
      true,
    );
    expect(
      filesMayContainAllTokens([missing, f1, f2], ["alpha", "gamma"]),
    ).toBe(false);
  });

  it("does not bleed carry bytes from one file into the next", () => {
    const f1 = writeTempFile("bleed1.jsonl", '{"msg":"abc');
    const f2 = writeTempFile("bleed2.jsonl", 'def"}\n');
    expect(filesMayContainAllTokens([f1, f2], ["abcdef"])).toBe(false);
  });

  it("handles mixed-case 2-byte anchor pairs, single-char tokens, punctuation, and >4096-byte tokens", () => {
    const mixed = writeTempFile(
      "mixed-pairs.jsonl",
      '{"msg":"TrElLiS tReLlIs Foo-Bar X"}\n',
    );
    expect(filesMayContainAllTokens([mixed], ["trellis"])).toBe(true);
    expect(filesMayContainAllTokens([mixed], ["foo-bar"])).toBe(true);
    expect(filesMayContainAllTokens([mixed], ["x"])).toBe(true);
    expect(filesMayContainAllTokens([mixed], ["z"])).toBe(false);

    const longTok = "q".repeat(5000);
    const longFile = writeTempFile("long-tok.jsonl", `{"msg":"${longTok}"}\n`);
    expect(filesMayContainAllTokens([longFile], [longTok])).toBe(true);
    expect(filesMayContainAllTokens([longFile], [`${longTok}r`])).toBe(false);
  });
});
