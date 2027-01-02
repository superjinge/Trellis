/**
 * Search scoring and text matching over cleaned dialogue.
 */

import type { DialogueTurn, SearchExcerpt, SearchHit } from "./types.js";

/**
 * Weighted-density relevance score:
 *   `(3 * userCount + asstCount) / totalTurns`
 * Higher = the session is more topically concentrated on the query AND the
 * user themselves brought it up (user hits weighted ×3 — the user's own words
 * anchor "what they actually cared about"; assistant elaboration is downstream
 * noise). Normalized by `totalTurns` so a tight short session can outrank a
 * sprawling long one.
 */
export function relevanceScore(h: SearchHit): number {
  if (h.totalTurns === 0) return 0;
  return (3 * h.userCount + h.asstCount) / h.totalTurns;
}

/** Find the paragraph-aligned chunk surrounding a hit position. A "chunk" is
 * the contiguous text bounded by the nearest blank-line breaks (`\n\n`) on
 * either side. If the natural paragraph exceeds `maxChars`, fall back to a
 * centered char window — and report the truncation so callers can mark it. */
export function chunkAround(
  text: string,
  hitIdx: number,
  maxChars: number,
): { start: number; end: number; truncated: boolean } {
  const startPara = text.lastIndexOf("\n\n", hitIdx);
  let start = startPara === -1 ? 0 : startPara + 2;
  const endPara = text.indexOf("\n\n", hitIdx);
  let end = endPara === -1 ? text.length : endPara;
  let truncated = false;
  if (end - start > maxChars) {
    start = Math.max(0, hitIdx - Math.floor(maxChars / 2));
    end = Math.min(text.length, hitIdx + Math.ceil(maxChars / 2));
    truncated = true;
  }
  return { start, end, truncated };
}

/**
 * Multi-token AND grep over cleaned dialogue. Whitespace-split tokens; a turn
 * matches iff every token (case-insensitive) appears in it. `count` is the
 * total occurrence count across all tokens within matching turns. Excerpts are
 * paragraph-aligned chunks around each hit, deduped by chunk start; user-role
 * chunks are listed before assistant chunks.
 *
 * Compaction-boundary markers are skipped for both the hit counts and
 * `totalTurns`. Since the pool now holds the pre-compaction turns themselves,
 * the platform's summary sitting in the marker restates them — scoring both
 * would count one topic twice. Duplicate *dialogue* is deduped where it is
 * produced (the adapters), not here: two identical turns a user really sent are
 * two turns.
 */
interface HitPosition {
  readonly idx: number;
  readonly tokIdx: number;
  readonly len: number;
}

function lowerBoundHit(
  hits: readonly HitPosition[],
  targetIdx: number,
): number {
  let lo = 0;
  let hi = hits.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (hits[mid].idx < targetIdx) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function popcount32(x: number): number {
  let v = x;
  v -= (v >>> 1) & 0x55555555;
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function windowContainsToken(
  hay: string,
  tok: string,
  start: number,
  end: number,
): boolean {
  const pos = hay.indexOf(tok, start);
  return pos !== -1 && pos + tok.length <= end;
}

/**
 * Count how many query tokens occur fully inside `[start, end)`.
 *
 * Uses sorted `hitPositions` with a 31-bit mask in the common case. A greedy
 * non-overlapping `indexOf` pass can only hide an occurrence inside
 * `[start, end)` when an earlier/later match straddles `start` or `end`, so
 * only those straddling bits fall back to `windowContainsToken` (and queries
 * with >31 tokens check directly without allocating a slice).
 */
function countWindowCoverage(
  hay: string,
  tokens: readonly string[],
  hitPositions: readonly HitPosition[],
  start: number,
  end: number,
  maxTokenLen: number,
  allMask: number,
): number {
  if (tokens.length > 31) {
    let coverage = 0;
    for (const tok of tokens) {
      if (windowContainsToken(hay, tok, start, end)) coverage++;
    }
    return coverage;
  }

  const first = lowerBoundHit(hitPositions, start);
  let mask = 0;
  let straddleMask = 0;
  for (let p = first; p < hitPositions.length; p++) {
    const h = hitPositions[p];
    if (h.idx >= end) break;
    const bit = 1 << h.tokIdx;
    if (h.idx + h.len <= end) mask |= bit;
    else straddleMask |= bit;
  }
  if (mask === allMask) return tokens.length;

  const minLeftIdx = start - maxTokenLen;
  for (let k = first - 1; k >= 0; k--) {
    const h = hitPositions[k];
    if (h.idx <= minLeftIdx) break;
    if (h.idx + h.len > start) straddleMask |= 1 << h.tokIdx;
  }

  let coverage = popcount32(mask);
  let ambiguous = straddleMask & ~mask;
  while (ambiguous !== 0) {
    const lsb = ambiguous & -ambiguous;
    const tokIdx = 31 - Math.clz32(lsb);
    if (windowContainsToken(hay, tokens[tokIdx], start, end)) coverage++;
    ambiguous ^= lsb;
  }
  return coverage;
}

export function searchInDialogue(
  turns: readonly DialogueTurn[],
  kw: string,
  maxExcerpts = 3,
  chunkChars = 400,
): SearchHit {
  const tokens = kw.toLowerCase().split(/\s+/).filter(Boolean);
  const tokenCount = tokens.length;
  if (tokenCount === 0) {
    let totalTurns = 0;
    for (const t of turns) {
      if (t.kind !== "marker") totalTurns++;
    }
    return {
      count: 0,
      userCount: 0,
      asstCount: 0,
      totalTurns,
      excerpts: [],
    };
  }

  let maxTokenLen = 0;
  for (let i = 0; i < tokenCount; i++) {
    if (tokens[i].length > maxTokenLen) maxTokenLen = tokens[i].length;
  }
  const allMask = tokenCount <= 31 ? (1 << tokenCount) - 1 : 0;
  const firstHits = new Array<number>(tokenCount);
  const tokenFreq = new Array<number>(tokenCount);

  let totalTurns = 0;
  let userCount = 0;
  let asstCount = 0;
  const userExcerpts: SearchExcerpt[] = [];
  const asstExcerpts: SearchExcerpt[] = [];

  for (const t of turns) {
    if (t.kind === "marker") continue;
    totalTurns++;

    const hay = t.text.toLowerCase();
    let allPresent = true;
    for (let tokIdx = 0; tokIdx < tokenCount; tokIdx++) {
      const idx = hay.indexOf(tokens[tokIdx], 0);
      if (idx === -1) {
        allPresent = false;
        break;
      }
      firstHits[tokIdx] = idx;
    }
    if (!allPresent) continue;

    const hitPositions: HitPosition[] = [];
    let turnHits = 0;
    for (let tokIdx = 0; tokIdx < tokenCount; tokIdx++) {
      const tok = tokens[tokIdx];
      const len = tok.length;
      let idx = firstHits[tokIdx];
      let n = 0;
      while (idx !== -1) {
        n++;
        turnHits++;
        hitPositions.push({ idx, tokIdx, len });
        idx = hay.indexOf(tok, idx + len);
      }
      tokenFreq[tokIdx] = n;
    }
    if (t.role === "user") userCount += turnHits;
    else asstCount += turnHits;
    hitPositions.sort((a, b) => a.idx - b.idx);

    interface Candidate {
      start: number;
      end: number;
      truncated: boolean;
      coverage: number;
      rarity: number;
    }
    const candidates: Candidate[] = [];
    const seenStarts = new Set<number>();
    for (const { idx, tokIdx } of hitPositions) {
      const { start, end, truncated } = chunkAround(t.text, idx, chunkChars);
      if (seenStarts.has(start)) continue;
      seenStarts.add(start);
      const coverage = countWindowCoverage(
        hay,
        tokens,
        hitPositions,
        start,
        end,
        maxTokenLen,
        allMask,
      );
      const rarity = 1 / (tokenFreq[tokIdx] || 1);
      candidates.push({ start, end, truncated, coverage, rarity });
    }
    candidates.sort((a, b) => {
      if (b.coverage !== a.coverage) return b.coverage - a.coverage;
      if (b.rarity !== a.rarity) return b.rarity - a.rarity;
      return a.start - b.start;
    });
    for (const c of candidates) {
      let snippet = t.text.slice(c.start, c.end).trim();
      if (c.truncated) {
        if (c.start > 0) snippet = "…" + snippet;
        if (c.end < t.text.length) snippet += "…";
      }
      (t.role === "user" ? userExcerpts : asstExcerpts).push({
        role: t.role,
        snippet,
      });
    }
  }

  const excerpts = [...userExcerpts, ...asstExcerpts].slice(0, maxExcerpts);
  return {
    count: userCount + asstCount,
    userCount,
    asstCount,
    totalTurns,
    excerpts,
  };
}
