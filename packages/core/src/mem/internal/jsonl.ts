/**
 * Streaming JSONL / JSON readers for the persisted-session adapters.
 *
 * Zero-dependency on purpose — `@mindfoldhq/trellis-core` does not depend on
 * `zod`. The original CLI implementation validated every line against a Zod
 * schema; the external session formats were all declared `.loose()` with every
 * field `.optional()`, so the only thing the schema actually rejected was a
 * top-level non-object line — which the `0x7b` byte-prefix fast-reject already
 * filters. Adapters therefore receive each parsed line cast to a hand-written
 * loose interface and read fields defensively.
 */

import * as fs from "node:fs";

const CHUNK = 256 * 1024;
const SHARED_SCAN_OVERLAP_CAP = 4096;
const SHARED_SCAN_BUF = Buffer.allocUnsafe(CHUNK + SHARED_SCAN_OVERLAP_CAP);
let sharedScanBufInUse = false;
const TAIL_CHUNK = 64 * 1024;
const TAIL_DEFAULT_MAX_SCAN_BYTES = 256 * 1024;
const OPEN_BRACE = 0x7b; // '{'
const NEWLINE = 0x0a; // '\n'
const BACKSLASH = 0x5c; // '\\'
const BACKSLASH_U = Buffer.from("\\u", "ascii");
const KELVIN_UTF8 = Buffer.from([0xe2, 0x84, 0xaa]); // U+212A 'K'.toLowerCase() === 'k'
const CAPITAL_I_DOT_UTF8 = Buffer.from([0xc4, 0xb0]); // U+0130 'İ'.toLowerCase() === 'i\u0307'
const MIN_OVERLAP = 5; // Covers partial "\uXXX" escape across chunk edges.

/** ASCII lowercase lookup table (leaves non-ASCII bytes unchanged). */
const ASCII_LOWER = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  ASCII_LOWER[i] = i >= 0x41 && i <= 0x5a ? i + 0x20 : i;
}

/**
 * Coarse rarity ranking for picking the anchor byte in `fileMayContainAllTokens`
 * (smaller = rarer in English/JSON corpora -> fewer `memchr` hits to verify).
 */
const BYTE_RANK = new Uint8Array(256);
const COMMON_ORDER =
  ' ":e{},tnairoslhcdumwfgypbvkjxqz0123456789._-';
for (let i = 0; i < COMMON_ORDER.length; i++) {
  const code = COMMON_ORDER.charCodeAt(i);
  BYTE_RANK[code] = 255 - i;
}

/** Parse one raw JSONL line slice as an object and invoke `callback`.
 * Returns `true` when `callback` returned `"stop"`. */
function emitJsonlLine<T>(
  buf: Uint8Array,
  start: number,
  end: number,
  callback: (obj: T) => unknown,
): boolean {
  if (end <= start || buf[start] !== OPEN_BRACE) return false;
  const line = Buffer.isBuffer(buf)
    ? buf.toString("utf8", start, end)
    : Buffer.from(buf.buffer, buf.byteOffset + start, end - start).toString(
        "utf8",
      );
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return false;
  }
  return callback(raw as T) === "stop";
}

/** Join byte chunks ordered from left (earlier in file) to right. */
function concatChunks(chunks: Buffer[]): Buffer {
  return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
}

/** Read exactly `length` bytes at `position`, handling short `readSync` calls. */
function readAtExact(
  fd: number,
  target: Buffer,
  targetOffset: number,
  length: number,
  position: number,
): number {
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, target, targetOffset + total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  return total;
}

/**
 * Walk a JSONL file line-by-line, invoking `onLine` with each parsed object.
 * Bad JSON lines are skipped. Returning the literal `"stop"` from `onLine`
 * halts iteration.
 *
 * Chunked sync streaming: 256 KB read window, leftover preserved across chunks
 * for split-line reassembly — bounded heap on multi-MB session files and a
 * `"stop"` short-circuit that avoids reading the whole file when only the head
 * is needed.
 *
 * Byte-prefix fast-reject: a JSONL event line virtually always begins with `{`.
 * Lines whose first byte is not `{` are blanks / log preambles / partial writes
 * and are skipped before paying the `JSON.parse` cost.
 */
export function readJsonl<T>(file: string, onLine: (obj: T) => unknown): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  const buf = Buffer.alloc(CHUNK);
  let leftover = "";
  try {
    let stop = false;
    while (!stop) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n === 0) break;
      const chunk = leftover + buf.toString("utf8", 0, n);
      let from = 0;
      while (true) {
        const nl = chunk.indexOf("\n", from);
        if (nl === -1) {
          leftover = chunk.slice(from);
          break;
        }
        const line = chunk.slice(from, nl);
        from = nl + 1;
        if (!line) continue;
        if (line.charCodeAt(0) !== OPEN_BRACE) continue;
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          continue;
        }
        if (onLine(raw as T) === "stop") {
          stop = true;
          break;
        }
      }
    }
    if (!stop && leftover) {
      // File ended without a trailing newline — process the last partial line.
      const line = leftover;
      if (line.charCodeAt(0) === OPEN_BRACE) {
        try {
          const raw: unknown = JSON.parse(line);
          onLine(raw as T);
        } catch {
          /* skip */
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Read just the first parseable JSONL object (stops after one line). */
export function readJsonlFirst<T>(file: string): T | undefined {
  let result: T | undefined;
  readJsonl<T>(file, (obj) => {
    result = obj;
    return "stop";
  });
  return result;
}

/** Find the first JSONL object satisfying `predicate`, scanning at most
 * `maxLines` lines. */
export function findInJsonl<T>(
  file: string,
  predicate: (obj: T) => boolean,
  maxLines = 200,
): T | undefined {
  let count = 0;
  let hit: T | undefined;
  readJsonl<T>(file, (obj) => {
    count++;
    if (predicate(obj)) {
      hit = obj;
      return "stop";
    }
    if (count >= maxLines) return "stop";
  });
  return hit;
}

/** Read and JSON-parse a whole file; returns `undefined` on read / parse
 * failure. The caller is responsible for shape-checking the result. */
export function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

/**
 * Walk a JSONL file backward from EOF, invoking `onLineFromEnd` with each
 * parsed object starting from the last line. Bad JSON lines and lines not
 * starting with `{` are skipped. Returning the literal `"stop"` halts
 * iteration immediately without reading earlier windows.
 *
 * Scans at most `maxScanBytes` bytes backward from EOF (default 256 KB).
 * When the scan stops before byte 0, the leading partial line fragment at the
 * window floor is discarded because it may have been truncated mid-line.
 */
export function readJsonlTail<T>(
  file: string,
  onLineFromEnd: (obj: T) => unknown,
  maxScanBytes = TAIL_DEFAULT_MAX_SCAN_BYTES,
): void {
  if (maxScanBytes <= 0) return;
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return;
    const floor = Math.max(0, size - maxScanBytes);
    const windowSize = Math.min(TAIL_CHUNK, size - floor);
    const buf = Buffer.allocUnsafe(windowSize);
    // Accumulated line fragments to the right of the current window (stored
    // right-to-left and reversed once on emit to keep multi-chunk lines O(L)).
    const carryParts: Buffer[] = [];
    let cursor = size;

    while (cursor > floor) {
      const toRead = Math.min(windowSize, cursor - floor);
      const windowStart = cursor - toRead;
      const n = readAtExact(fd, buf, 0, toRead, windowStart);
      if (n === 0) break;
      const chunk = n === buf.length ? buf : buf.subarray(0, n);
      let end = n;
      let isRightEdge = true;

      while (true) {
        const nl = end > 0 ? chunk.lastIndexOf(NEWLINE, end - 1) : -1;
        if (nl === -1) break;
        const lineStart = nl + 1;
        if (isRightEdge && carryParts.length > 0) {
          if (end > lineStart) {
            carryParts.push(chunk.subarray(lineStart, end));
          }
          carryParts.reverse();
          const full = concatChunks(carryParts);
          carryParts.length = 0;
          if (emitJsonlLine(full, 0, full.length, onLineFromEnd)) return;
        } else if (emitJsonlLine(chunk, lineStart, end, onLineFromEnd)) {
          return;
        }
        isRightEdge = false;
        end = nl;
      }

      if (windowStart === 0) {
        if (isRightEdge && carryParts.length > 0) {
          if (end > 0) {
            carryParts.push(chunk.subarray(0, end));
          }
          carryParts.reverse();
          const full = concatChunks(carryParts);
          carryParts.length = 0;
          emitJsonlLine(full, 0, full.length, onLineFromEnd);
        } else if (end > 0) {
          emitJsonlLine(chunk, 0, end, onLineFromEnd);
        }
        break;
      }

      if (windowStart > floor) {
        if (end > 0) {
          carryParts.push(Buffer.from(chunk.subarray(0, end)));
        }
      } else {
        // Reached `floor > 0` without encountering a newline for this fragment;
        // drop it because it may start mid-line.
        carryParts.length = 0;
      }
      cursor = windowStart;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Walk a JSONL file forward using raw UTF-8 byte lines (`0x0a`-delimited),
 * invoking `JSON.parse` only when `lineBuf[0] === 0x7b` (`{`) AND
 * `lineBytePredicate(lineBuf)` returns `true`.
 *
 * The `lineBuf` passed to `lineBytePredicate` is a borrowed view valid only
 * for the duration of the synchronous call. Returning `"stop"` from `onLine`
 * halts iteration. Multi-byte UTF-8 sequences split across 256 KB read edges
 * are reassembled as raw bytes before decoding.
 */
export function readJsonlFiltered<T>(
  file: string,
  lineBytePredicate: (lineBuf: Uint8Array) => boolean,
  onLine: (obj: T) => unknown,
): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return;
  }
  const buf = Buffer.allocUnsafe(CHUNK);
  const leftoverParts: Buffer[] = [];
  try {
    let stop = false;
    while (!stop) {
      const n = fs.readSync(fd, buf, 0, CHUNK, null);
      if (n === 0) break;
      const view = n === CHUNK ? buf : buf.subarray(0, n);
      let from = 0;

      while (from < n) {
        const nl = view.indexOf(NEWLINE, from);
        if (nl === -1) {
          leftoverParts.push(Buffer.from(view.subarray(from, n)));
          break;
        }
        if (leftoverParts.length > 0) {
          if (nl > from) {
            leftoverParts.push(view.subarray(from, nl));
          }
          const lineBuf = concatChunks(leftoverParts);
          leftoverParts.length = 0;
          if (
            lineBuf.length > 0 &&
            lineBuf[0] === OPEN_BRACE &&
            lineBytePredicate(lineBuf) &&
            emitJsonlLine(lineBuf, 0, lineBuf.length, onLine)
          ) {
            stop = true;
            break;
          }
        } else if (nl > from && view[from] === OPEN_BRACE) {
          const lineBuf = view.subarray(from, nl);
          if (
            lineBytePredicate(lineBuf) &&
            emitJsonlLine(view, from, nl, onLine)
          ) {
            stop = true;
            break;
          }
        }
        from = nl + 1;
      }
    }

    if (!stop && leftoverParts.length > 0) {
      const lineBuf = concatChunks(leftoverParts);
      if (
        lineBuf.length > 0 &&
        lineBuf[0] === OPEN_BRACE &&
        lineBytePredicate(lineBuf)
      ) {
        emitJsonlLine(lineBuf, 0, lineBuf.length, onLine);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

interface ByteTokenMatcher {
  readonly lowerBytes: Uint8Array;
  readonly anchorPos: number;
  readonly anchorLo: number;
  readonly anchorHi: number;
  readonly hasK: boolean;
  readonly hasI: boolean;
  readonly charPresent: Uint8Array;
  found: boolean;
}

function isJsonEscapableAscii(code: number): boolean {
  return (
    code < 0x20 ||
    code === 0x22 || // '"'
    code === 0x5c || // '\'
    code === 0x2f // '/'
  );
}

function compileByteTokenMatcher(token: string): ByteTokenMatcher | null {
  const len = token.length;
  if (len === 0) return null;
  const lowerBytes = new Uint8Array(len);
  const charPresent = new Uint8Array(128);
  let anchorPos = 0;
  let bestRank = 256;
  let hasK = false;
  let hasI = false;

  for (let i = 0; i < len; i++) {
    const code = token.charCodeAt(i);
    // Non-ASCII or JSON-escapable chars may take alternate byte forms
    // (UTF-8 case folding, \", \\, \n, \uXXXX) — conservatively assume match.
    if (code >= 0x80 || isJsonEscapableAscii(code)) return null;
    const lo = ASCII_LOWER[code];
    lowerBytes[i] = lo;
    charPresent[lo] = 1;
    if (lo === 0x6b) hasK = true;
    if (lo === 0x69) hasI = true;
    const rank = BYTE_RANK[lo];
    if (rank < bestRank) {
      bestRank = rank;
      anchorPos = i;
    }
  }

  const anchorLo = lowerBytes[anchorPos];
  const anchorHi =
    anchorLo >= 0x61 && anchorLo <= 0x7a ? anchorLo - 0x20 : anchorLo;
  return {
    lowerBytes,
    anchorPos,
    anchorLo,
    anchorHi,
    hasK,
    hasI,
    charPresent,
    found: false,
  };
}

function verifyAsciiLowerAt(
  view: Uint8Array,
  start: number,
  lowerBytes: Uint8Array,
): boolean {
  const len = lowerBytes.length;
  if (start < 0 || start + len > view.length) return false;
  for (let i = 0; i < len; i++) {
    if (ASCII_LOWER[view[start + i]] !== lowerBytes[i]) return false;
  }
  return true;
}

/**
 * Match using single-byte rarest anchor `Buffer.indexOf` (NEON SIMD `memchr`
 * on Apple Silicon / Node v25). Empirical benchmarking across all 6 queries on
 * the 669-session corpus proved 1-byte `memchr` beats `lowerBuf` + 4× 2-byte
 * `pairVariants` by 1.3x–2.2x because 2-byte `Buffer.indexOf` falls off the
 * SIMD fast path and multiplies passes over unmatched files.
 */
function chunkMatchesByteToken(
  view: Buffer,
  matcher: ByteTokenMatcher,
): boolean {
  const { anchorLo, anchorHi, anchorPos, lowerBytes } = matcher;
  let pos = view.indexOf(anchorLo, 0);
  if (lowerBytes.length === 1) {
    if (pos !== -1) return true;
    return anchorHi !== anchorLo && view.indexOf(anchorHi, 0) !== -1;
  }
  while (pos !== -1) {
    if (verifyAsciiLowerAt(view, pos - anchorPos, lowerBytes)) return true;
    pos = view.indexOf(anchorLo, pos + 1);
  }
  if (anchorHi !== anchorLo) {
    pos = view.indexOf(anchorHi, 0);
    while (pos !== -1) {
      if (verifyAsciiLowerAt(view, pos - anchorPos, lowerBytes)) return true;
      pos = view.indexOf(anchorHi, pos + 1);
    }
  }
  return false;
}

function hexDigitValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return -1;
}

function isUnescapedUnicodeLead(
  view: Uint8Array,
  backslashPos: number,
  isFirstChunk: boolean,
): boolean {
  if (backslashPos === 0 || view[backslashPos - 1] !== BACKSLASH) return true;
  let run = 1;
  let q = backslashPos - 1;
  while (q >= 0 && view[q] === BACKSLASH) {
    run++;
    q--;
  }
  if (!isFirstChunk && q < 0) return true;
  return (run & 1) === 1;
}

function markMatchersWithChar(
  matchers: ByteTokenMatcher[],
  asciiLowerCode: number,
): number {
  let newlyFound = 0;
  for (const m of matchers) {
    if (!m.found && m.charPresent[asciiLowerCode] === 1) {
      m.found = true;
      newlyFound++;
    }
  }
  return newlyFound;
}

function markMatchersForUnicodeEscapes(
  view: Buffer,
  matchers: ByteTokenMatcher[],
  isFirstChunk: boolean,
): number {
  let newlyFound = 0;
  let p = view.indexOf(BACKSLASH_U, 0);
  while (p !== -1) {
    if (p + 6 > view.length) break;
    if (isUnescapedUnicodeLead(view, p, isFirstChunk)) {
      const h0 = hexDigitValue(view[p + 2]);
      const h1 = hexDigitValue(view[p + 3]);
      const h2 = hexDigitValue(view[p + 4]);
      const h3 = hexDigitValue(view[p + 5]);
      if (h0 !== -1 && h1 !== -1 && h2 !== -1 && h3 !== -1) {
        const cp = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
        if (cp < 0x80) {
          newlyFound += markMatchersWithChar(matchers, ASCII_LOWER[cp]);
        } else if (cp === 0x212a) {
          newlyFound += markMatchersWithChar(matchers, 0x6b);
        } else if (cp === 0x0130) {
          newlyFound += markMatchersWithChar(matchers, 0x69);
        }
      }
    }
    p = view.indexOf(BACKSLASH_U, p + 2);
  }
  return newlyFound;
}

/**
 * Conservative raw-byte pre-filter across one or more files: returns `false`
 * only when it can prove at least one token cannot appear in the union of the
 * JSON-decoded contents of `files`.
 *
 * Keeps one matcher state across `files` so each file is opened and scanned at
 * most once. Missing files (e.g. optional `transcript_full.jsonl`) are skipped;
 * if zero files can be opened and at least one token requires matching, returns
 * `false`. Guarantees zero false negatives across ASCII case differences, JSON
 * escapes (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`), Unicode
 * case folding (`U+212A` -> `k`, `U+0130` -> `i\u0307`), non-ASCII UTF-8
 * tokens, and tokens/escapes split across chunk boundaries.
 */
export function filesMayContainAllTokens(
  files: readonly string[],
  asciiOrUtf8TokensLower: readonly string[],
): boolean {
  if (asciiOrUtf8TokensLower.length === 0) return true;

  const matchers: ByteTokenMatcher[] = [];
  let maxTokenLen = 0;
  let needsK = false;
  let needsI = false;
  for (const token of asciiOrUtf8TokensLower) {
    const compiled = compileByteTokenMatcher(token);
    if (compiled === null) continue;
    matchers.push(compiled);
    if (compiled.lowerBytes.length > maxTokenLen) {
      maxTokenLen = compiled.lowerBytes.length;
    }
    if (compiled.hasK) needsK = true;
    if (compiled.hasI) needsI = true;
  }

  // All tokens were empty, non-ASCII, or contained JSON-escapable bytes.
  if (matchers.length === 0) return true;

  const overlap = Math.max(maxTokenLen - 1, MIN_OVERLAP);
  const useShared = !sharedScanBufInUse && overlap <= SHARED_SCAN_OVERLAP_CAP;
  if (useShared) sharedScanBufInUse = true;
  const buf = useShared
    ? SHARED_SCAN_BUF
    : Buffer.allocUnsafe(CHUNK + overlap);
  let remaining = matchers.length;
  let openedAny = false;

  try {
    for (const file of files) {
      let fd: number;
      try {
        fd = fs.openSync(file, "r");
      } catch {
        continue;
      }
      openedAny = true;
      let carryLen = 0;
      let isFirstChunk = true;

      try {
        while (remaining > 0) {
          const n = fs.readSync(fd, buf, carryLen, CHUNK, null);
          if (n === 0) break;
          const total = carryLen + n;
          const view = total === buf.length ? buf : buf.subarray(0, total);

          for (const m of matchers) {
            if (!m.found && chunkMatchesByteToken(view, m)) {
              m.found = true;
              remaining--;
              if (remaining <= 0) return true;
            }
          }

          if (
            needsK &&
            view.indexOf(0xe2, 0) !== -1 &&
            view.indexOf(KELVIN_UTF8, 0) !== -1
          ) {
            remaining -= markMatchersWithChar(matchers, 0x6b);
            needsK = false;
            if (remaining <= 0) return true;
          }
          if (
            needsI &&
            view.indexOf(0xc4, 0) !== -1 &&
            view.indexOf(CAPITAL_I_DOT_UTF8, 0) !== -1
          ) {
            remaining -= markMatchersWithChar(matchers, 0x69);
            needsI = false;
            if (remaining <= 0) return true;
          }

          remaining -= markMatchersForUnicodeEscapes(
            view,
            matchers,
            isFirstChunk,
          );
          if (remaining <= 0) return true;

          carryLen = Math.min(total, overlap);
          if (carryLen > 0) {
            buf.copyWithin(0, total - carryLen, total);
          }
          isFirstChunk = false;
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    return openedAny && remaining <= 0;
  } finally {
    if (useShared) sharedScanBufInUse = false;
  }
}

/**
 * Conservative raw-byte pre-filter for a single file. Delegates to
 * {@link filesMayContainAllTokens}.
 */
export function fileMayContainAllTokens(
  file: string,
  asciiOrUtf8TokensLower: readonly string[],
): boolean {
  return filesMayContainAllTokens([file], asciiOrUtf8TokensLower);
}
