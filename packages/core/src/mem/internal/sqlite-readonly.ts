/**
 * Zero-dependency read-only SQLite file parser.
 *
 * `@mindfoldhq/trellis-core` is intentionally free of runtime dependencies —
 * `better-sqlite3` was tried for the OpenCode adapter and reverted because its
 * native build chain broke `npm install` on Windows + restricted networks. This
 * parser is the minimum viable reader needed by the ZCode `mem` adapter: list
 * tables, full-scan one table, return rows as `{ [columnName]: value }`. It is
 * NOT a SQL engine: no WHERE pushdown, no index lookup, no writes.
 *
 * Scope:
 *   - Database header (page size, db size, text encoding, WAL flag)
 *   - Table b-tree leaf (0x0d) + interior (0x05) traversal
 *   - Record decode for TEXT / INTEGER / NULL / float64 / BLOB(serial only)
 *   - Overflow page chains (long TEXT rows like ZCode `message.data`)
 *   - WAL replay: stable main/WAL snapshot, WAL-index `mxFrame` end mark, and
 *     cumulative header/frame checksum verification.
 *
 * Out of scope:
 *   - Non-`WITHOUT ROWID` index b-trees (only `WITHOUT ROWID` table roots
 *     traverse `0x02`/`0x0a` index pages; auxiliary indexes are skipped).
 *
 * Format references:
 *   - https://www.sqlite.org/fileformat2.html
 *   - https://www.sqlite.org/walformat.html
 *
 * All multi-byte integers are big-endian (SQLite's native byte order).
 */

import * as fs from "node:fs";

// ---------- public types ----------

/** One row from `scanTable`, keyed by column name. Values are decoded JS
 * primitives. NULL → null, INTEGER → number, TEXT → string, BLOB →
 * Uint8Array, float → number. Columns are keyed by the CREATE TABLE column
 * order; if the column-name parse failed, keys fall back to `col0`, `col1`... */
export type SqliteRow = Record<string, unknown>;

export interface SqliteTableInfo {
  name: string;
  rootPgno: number;
  /** The raw `CREATE TABLE` SQL (used to recover column names). */
  sql: string;
}

export interface SqliteReadOnly {
  /** List user tables (type='table') from sqlite_master. */
  listTables(): SqliteTableInfo[];
  /** Full-scan a table by name, yielding rows. Returns [] when the table is
   * missing. Throws `SqliteParseError` on structural corruption. */
  scanTable(
    tableName: string,
    predicate?: (row: SqliteRow) => boolean,
  ): SqliteRow[];
  /** The db file path this reader was opened against. */
  readonly dbPath: string;
  close(): void;
}

// ---------- errors ----------

/** Thrown when the SQLite file is structurally invalid. Adapters are expected
 * to catch this and degrade to an empty result rather than crash the CLI. */
export class SqliteParseError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SqliteParseError";
  }
}

/**
 * Thrown when the database files do not remain stable across all snapshot
 * capture attempts. This is deliberately distinct from a malformed database:
 * callers must not parse a snapshot whose consistency they could not verify.
 */
export class SqliteSnapshotUnstableError extends SqliteParseError {
  constructor(mainPath: string) {
    super(
      `SQLite main/WAL files changed while capturing a read snapshot: ${mainPath}`,
    );
    this.name = "SqliteSnapshotUnstableError";
  }
}

// ---------- low-level byte readers (big-endian) ----------

/** Read one byte at `off`, treating out-of-range reads as 0. Avoids the
 * `no-non-null-assertion` lint rule while keeping byte access concise. */
function byteAt(buf: Uint8Array, off: number): number {
  return off >= 0 && off < buf.length ? buf[off] : 0;
}

function readUint32BE(buf: Uint8Array, off: number): number {
  return (
    (byteAt(buf, off) * 0x1000000 +
      ((byteAt(buf, off + 1) << 16) |
        (byteAt(buf, off + 2) << 8) |
        byteAt(buf, off + 3))) >>>
    0
  );
}

function readUint16BE(buf: Uint8Array, off: number): number {
  return ((byteAt(buf, off) << 8) | byteAt(buf, off + 1)) >>> 0;
}

function readUint8(buf: Uint8Array, off: number): number {
  return byteAt(buf, off);
}

/**
 * Decode a SQLite varint (1-9 bytes, big-endian, high bit = continuation).
 * Returns the integer value and the offset past the varint. The 9th byte
 * contributes all 8 bits.
 *
 * Uses multiplication (`* 128` / `* 256`) rather than left-shift (`<< 7`):
 * `<<` coerces to int32 and wraps past 2³¹, which would corrupt large
 * varints (rowids > 2³¹, or TEXT/BLOB serial types > ~2⁴⁰). Multiplication
 * preserves full precision up to 2⁵³ (Number.MAX_SAFE_INTEGER), which covers
 * every value SQLite can store.
 */
function readVarint(
  buf: Uint8Array,
  off: number,
): { value: number; next: number } {
  let result = 0;
  for (let i = 0; i < 8; i++) {
    const byte = byteAt(buf, off + i);
    if (byte < 0x80) {
      result = result * 128 + byte;
      return { value: result, next: off + i + 1 };
    }
    result = result * 128 + (byte & 0x7f);
  }
  // 9th byte: all 8 bits
  const ninth = byteAt(buf, off + 8);
  result = result * 256 + ninth;
  return { value: result, next: off + 9 };
}

/**
 * Decode a big-endian signed integer of `n` bytes (1,2,3,4,6,8) into a
 * JS number. Used for INTEGER column serial types.
 *
 * Uses `BigInt` for `n > 6` so negative 64-bit integers within JS's safe
 * integer range (`[-2^53+1, 2^53-1]`) never lose low bits while accumulating
 * unsigned values near `2^64` in float64.
 */
function readSignedBE(buf: Uint8Array, off: number, n: number): number {
  if (n > 6) {
    let val = 0n;
    for (let i = 0; i < n; i++) {
      val = (val << 8n) | BigInt(byteAt(buf, off + i));
    }
    const bits = BigInt(n * 8);
    if (val >= 1n << (bits - 1n)) val -= 1n << bits;
    return Number(val);
  }
  let val = 0;
  for (let i = 0; i < n; i++) val = val * 256 + byteAt(buf, off + i);
  // Sign-extend if the high bit is set.
  const bits = n * 8;
  if (val >= 2 ** (bits - 1)) val -= 2 ** bits;
  return val;
}

// ---------- db header ----------

interface DbHeader {
  pageSize: number; // bytes (1 means 65536)
  dbSizePages: number; // page count in main db file
  textEncoding: 1 | 2 | 3; // 1=UTF-8, 2=UTF-16le, 3=UTF-16be
  reservedBytes: number; // per-page reserved region size
}

const DB_HEADER_SIZE = 100;
const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;
const WAL_INDEX_HEADER_SIZE = 96;
const SNAPSHOT_ATTEMPTS = 3;

function parseDbHeader(buf: Uint8Array): DbHeader {
  // Magic "SQLite format 3\0" (note: mixed-case, lowercase 'i').
  if (
    buf[0] !== 0x53 || // S
    buf[1] !== 0x51 || // Q
    buf[2] !== 0x4c || // l
    buf[3] !== 0x69 || // i
    buf[4] !== 0x74 || // t
    buf[5] !== 0x65 // e
  ) {
    throw new SqliteParseError("not a SQLite database (bad magic)");
  }
  const ps = readUint16BE(buf, 16);
  const pageSize = ps === 1 ? 65536 : ps;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) {
    throw new SqliteParseError(`invalid page size ${pageSize}`);
  }
  const textEncoding = readUint32BE(buf, 56) as 1 | 2 | 3;
  const reservedBytes = readUint8(buf, 20);
  const dbSizePages = readUint32BE(buf, 28);
  return {
    pageSize,
    dbSizePages,
    textEncoding: textEncoding || 1,
    reservedBytes,
  };
}

// ---------- WAL ----------

interface WalState {
  /** pgno → latest page bytes (Uint8Array of length pageSize). */
  pageMap: Map<number, Uint8Array>;
}

interface WalIndexHeader {
  pageSize: number;
  mxFrame: number;
  nPage: number;
  frameChecksum1: number;
  frameChecksum2: number;
  salt1: number;
  salt2: number;
  bigEndianChecksum: boolean;
}

interface FileStamp {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  dev: number;
  ino: number;
}

interface SqliteSnapshot {
  mainFd: number;
  mainStamp: FileStamp;
  walBytes: Uint8Array | null;
  walIndex: WalIndexHeader | null;
}

const HOST_IS_LITTLE_ENDIAN = (() => {
  const bytes = new Uint8Array(4);
  new Uint32Array(bytes.buffer)[0] = 1;
  return bytes[0] === 1;
})();

function readUint32LE(buf: Uint8Array, off: number): number {
  return (
    (byteAt(buf, off) |
      (byteAt(buf, off + 1) << 8) |
      (byteAt(buf, off + 2) << 16) |
      (byteAt(buf, off + 3) * 0x1000000)) >>>
    0
  );
}

function readUint32Native(buf: Uint8Array, off: number): number {
  return HOST_IS_LITTLE_ENDIAN
    ? readUint32LE(buf, off)
    : readUint32BE(buf, off);
}

function readUint16Native(buf: Uint8Array, off: number): number {
  return HOST_IS_LITTLE_ENDIAN
    ? (byteAt(buf, off) | (byteAt(buf, off + 1) << 8)) >>> 0
    : readUint16BE(buf, off);
}

function equalBytes(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function stampFromStat(stat: fs.Stats): FileStamp {
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    dev: stat.dev,
    ino: stat.ino,
  };
}

function fileStamp(path: string): FileStamp | null {
  try {
    return stampFromStat(fs.statSync(path));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

function fileDescriptorStamp(fd: number): FileStamp {
  return stampFromStat(fs.fstatSync(fd));
}

function sameStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.dev === b.dev &&
    a.ino === b.ino
  );
}

function readOptionalFile(path: string): Uint8Array | null {
  try {
    return fs.readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw error;
  }
}

function readWalIndexPrefix(path: string): Uint8Array | null {
  const bytes = readOptionalFile(path);
  return bytes === null
    ? null
    : bytes.subarray(0, Math.min(bytes.length, WAL_INDEX_HEADER_SIZE));
}

function walChecksum(
  bytes: Uint8Array,
  off: number,
  length: number,
  bigEndian: boolean,
  seed0: number,
  seed1: number,
): [number, number] {
  if (length % 8 !== 0) {
    throw new SqliteParseError("WAL checksum input is not 8-byte aligned");
  }
  const readWord = bigEndian ? readUint32BE : readUint32LE;
  let s0 = seed0 >>> 0;
  let s1 = seed1 >>> 0;
  for (let i = off; i < off + length; i += 8) {
    s0 = (s0 + readWord(bytes, i) + s1) >>> 0;
    s1 = (s1 + readWord(bytes, i + 4) + s0) >>> 0;
  }
  return [s0, s1];
}

function parseWalIndexHeader(bytes: Uint8Array | null): WalIndexHeader | null {
  if (bytes === null) return null;
  if (bytes.length < WAL_INDEX_HEADER_SIZE) {
    throw new SqliteParseError("WAL-index header is truncated");
  }
  const first = bytes.subarray(0, 48);
  const second = bytes.subarray(48, 96);
  if (!equalBytes(first, second)) {
    throw new SqliteParseError("WAL-index header copies disagree");
  }
  if (byteAt(first, 12) !== 1) {
    throw new SqliteParseError("WAL-index is not initialized");
  }
  const [checksum1, checksum2] = walChecksum(
    first,
    0,
    40,
    !HOST_IS_LITTLE_ENDIAN,
    0,
    0,
  );
  if (
    checksum1 !== readUint32Native(first, 40) ||
    checksum2 !== readUint32Native(first, 44)
  ) {
    throw new SqliteParseError("WAL-index header checksum mismatch");
  }
  const encodedPageSize = readUint16Native(first, 14);
  return {
    pageSize: encodedPageSize === 1 ? 65536 : encodedPageSize,
    mxFrame: readUint32Native(first, 16),
    nPage: readUint32Native(first, 20),
    frameChecksum1: readUint32Native(first, 24),
    frameChecksum2: readUint32Native(first, 28),
    salt1: readUint32BE(first, 32),
    salt2: readUint32BE(first, 36),
    bigEndianChecksum: byteAt(first, 13) !== 0,
  };
}

function captureSnapshot(mainPath: string): SqliteSnapshot {
  const walPath = mainPath + "-wal";
  const shmPath = mainPath + "-shm";
  let lastError: unknown;

  for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
    let mainFd: number | null = null;
    try {
      const shmBefore = readWalIndexPrefix(shmPath);
      const mainBefore = fileStamp(mainPath);
      const walBefore = fileStamp(walPath);
      if (mainBefore === null) {
        throw new SqliteParseError(`cannot read db file: ${mainPath}`);
      }

      mainFd = fs.openSync(mainPath, "r");
      const walBytes = readOptionalFile(walPath);

      const mainAfter = fileStamp(mainPath);
      const walAfter = fileStamp(walPath);
      const shmAfter = readWalIndexPrefix(shmPath);
      if (
        !sameStamp(mainBefore, mainAfter) ||
        !sameStamp(walBefore, walAfter) ||
        !equalBytes(shmBefore, shmAfter)
      ) {
        fs.closeSync(mainFd);
        mainFd = null;
        lastError = new SqliteSnapshotUnstableError(mainPath);
        continue;
      }

      const walIndex = walBytes === null ? null : parseWalIndexHeader(shmAfter);
      return {
        mainFd,
        mainStamp: mainAfter ?? mainBefore,
        walBytes,
        walIndex,
      };
    } catch (error) {
      if (mainFd !== null) fs.closeSync(mainFd);
      lastError = error;
    }
  }

  throw lastError instanceof SqliteParseError
    ? lastError
    : new SqliteParseError(
        `cannot capture SQLite snapshot: ${mainPath}`,
        lastError,
      );
}

/**
 * Validate and replay captured WAL bytes. Returns a page-overrides map or
 * `null` when the WAL is absent.
 *
 * Algorithm (per https://www.sqlite.org/walformat.html):
 *   1. Validate the 32-byte header checksum, salts, and page size.
 *   2. Use WAL-index `mxFrame` as the committed end mark when available;
 *      otherwise stop recovery at the first invalid/stale frame.
 *   3. Validate every frame's cumulative checksum seeded by the header.
 *   4. Replay pages through the committed end mark, with later frames winning.
 */
function loadWal(
  walBytes: Uint8Array | null,
  expectedPageSize: number,
  walIndex: WalIndexHeader | null,
): WalState | null {
  if (walBytes === null) return null;
  if (walBytes.length < WAL_HEADER_SIZE) return null;

  const magic = readUint32BE(walBytes, 0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) {
    throw new SqliteParseError("invalid WAL magic");
  }
  const bigEndianChecksum = magic === 0x377f0683;
  const walPageSize = readUint32BE(walBytes, 8);
  if (walPageSize !== expectedPageSize) {
    throw new SqliteParseError("WAL page size does not match database");
  }
  const salt1 = readUint32BE(walBytes, 16);
  const salt2 = readUint32BE(walBytes, 20);
  let [checksum1, checksum2] = walChecksum(
    walBytes,
    0,
    24,
    bigEndianChecksum,
    0,
    0,
  );
  if (
    checksum1 !== readUint32BE(walBytes, 24) ||
    checksum2 !== readUint32BE(walBytes, 28)
  ) {
    throw new SqliteParseError("WAL header checksum mismatch");
  }

  if (walIndex) {
    if (
      walIndex.pageSize !== expectedPageSize ||
      walIndex.salt1 !== salt1 ||
      walIndex.salt2 !== salt2 ||
      walIndex.bigEndianChecksum !== bigEndianChecksum
    ) {
      throw new SqliteParseError("WAL-index does not match WAL header");
    }
  }

  const frameSize = WAL_FRAME_HEADER_SIZE + expectedPageSize;
  const frameCount = Math.floor(
    (walBytes.length - WAL_HEADER_SIZE) / frameSize,
  );
  const frameLimit = walIndex?.mxFrame ?? frameCount;
  if (frameLimit > frameCount) {
    throw new SqliteParseError("WAL-index end mark exceeds WAL frame count");
  }

  let lastCommitFrame = -1;
  let validatedFrameCount = 0;
  for (let i = 0; i < frameLimit; i++) {
    const base = WAL_HEADER_SIZE + i * frameSize;
    const fSalt1 = readUint32BE(walBytes, base + 8);
    const fSalt2 = readUint32BE(walBytes, base + 12);
    if (fSalt1 !== salt1 || fSalt2 !== salt2) {
      if (walIndex) {
        throw new SqliteParseError(`WAL frame ${i + 1} salt mismatch`);
      }
      break;
    }
    [checksum1, checksum2] = walChecksum(
      walBytes,
      base,
      8,
      bigEndianChecksum,
      checksum1,
      checksum2,
    );
    [checksum1, checksum2] = walChecksum(
      walBytes,
      base + WAL_FRAME_HEADER_SIZE,
      expectedPageSize,
      bigEndianChecksum,
      checksum1,
      checksum2,
    );
    if (
      checksum1 !== readUint32BE(walBytes, base + 16) ||
      checksum2 !== readUint32BE(walBytes, base + 20)
    ) {
      if (walIndex) {
        throw new SqliteParseError(`WAL frame ${i + 1} checksum mismatch`);
      }
      break;
    }
    validatedFrameCount = i + 1;
    const dbSizeAfterCommit = readUint32BE(walBytes, base + 4);
    if (dbSizeAfterCommit !== 0) lastCommitFrame = i;
  }

  if (walIndex) {
    if (
      checksum1 !== walIndex.frameChecksum1 ||
      checksum2 !== walIndex.frameChecksum2
    ) {
      throw new SqliteParseError(
        "WAL end-mark checksum disagrees with WAL-index",
      );
    }
    if (frameLimit > 0 && lastCommitFrame !== frameLimit - 1) {
      throw new SqliteParseError("WAL-index end mark is not a commit frame");
    }
  }

  if (lastCommitFrame < 0) return { pageMap: new Map() };
  const pageMap = new Map<number, Uint8Array>();
  const replayFrameCount = walIndex
    ? frameLimit
    : Math.min(validatedFrameCount, lastCommitFrame + 1);
  for (let i = 0; i < replayFrameCount; i++) {
    const base = WAL_HEADER_SIZE + i * frameSize;
    const pgno = readUint32BE(walBytes, base);
    const pageStart = base + WAL_FRAME_HEADER_SIZE;
    pageMap.set(
      pgno,
      walBytes.subarray(pageStart, pageStart + expectedPageSize),
    );
  }
  return { pageMap };
}

// ---------- page source ----------

interface PageSource {
  pageSize: number;
  /** Read a page by 1-based number. Falls back to main db file when WAL has no
   * override. Returns a WAL view or a page-sized buffer read on demand. */
  getPage(pgno: number): Uint8Array;
}

function makePageSource(
  snapshot: SqliteSnapshot,
  header: DbHeader,
  wal: WalState | null,
): PageSource {
  return {
    pageSize: header.pageSize,
    getPage(pgno: number): Uint8Array {
      // WAL override first
      if (wal?.pageMap.has(pgno)) {
        const walPage = wal.pageMap.get(pgno);
        if (walPage) return walPage;
      }
      const start = (pgno - 1) * header.pageSize;
      const end = start + header.pageSize;
      if (end > snapshot.mainStamp.size) {
        // Page lives beyond the main file and has no WAL copy — treat as empty.
        return new Uint8Array(header.pageSize);
      }
      const page = new Uint8Array(header.pageSize);
      const bytesRead = readExactly(snapshot.mainFd, page, start);
      if (bytesRead !== header.pageSize) {
        throw new SqliteParseError(`short read for SQLite page ${pgno}`);
      }
      return page;
    },
  };
}

function readExactly(fd: number, target: Uint8Array, position: number): number {
  let offset = 0;
  while (offset < target.length) {
    const bytesRead = fs.readSync(
      fd,
      target,
      offset,
      target.length - offset,
      position + offset,
    );
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return offset;
}

function readMainHeader(snapshot: SqliteSnapshot): Uint8Array {
  const bytes = new Uint8Array(DB_HEADER_SIZE);
  const bytesRead = readExactly(snapshot.mainFd, bytes, 0);
  if (bytesRead !== DB_HEADER_SIZE) {
    throw new SqliteParseError("SQLite database header is truncated");
  }
  return bytes;
}

function isMainSnapshotStable(
  mainPath: string,
  snapshot: SqliteSnapshot,
): boolean {
  try {
    return (
      sameStamp(snapshot.mainStamp, fileStamp(mainPath)) &&
      sameStamp(snapshot.mainStamp, fileDescriptorStamp(snapshot.mainFd))
    );
  } catch {
    return false;
  }
}

// ---------- record decode ----------

interface DecodedRecord {
  values: unknown[];
}

/** Decode a record body (the payload of a table-leaf cell) into an array of
 * JS values. Serial type reference: https://www.sqlite.org/fileformat2.html
 * section 2.1. Only TEXT / INTEGER / NULL / float / BLOB are handled. The
 * caller supplies a reused `TextDecoder` (hoisted per scan) so we don't
 * allocate one per cell. */
function decodeRecord(
  payload: Uint8Array,
  td: InstanceType<typeof TextDecoder>,
): DecodedRecord {
  const headerLenInfo = readVarint(payload, 0);
  const headerLen = headerLenInfo.value;
  const headerEnd = headerLenInfo.next;
  if (headerLen < headerEnd || headerLen > payload.length) {
    throw new SqliteParseError("record header length exceeds payload");
  }

  // Collect serial types.
  const serialTypes: number[] = [];
  let p = headerEnd;
  while (p < headerLen) {
    const st = readVarint(payload, p);
    if (st.next > headerLen) {
      throw new SqliteParseError("record serial type overflows header");
    }
    serialTypes.push(st.value);
    p = st.next;
  }

  // Decode body values.
  const values: unknown[] = [];
  let bodyOff = headerLen;
  const ensureBytes = (len: number): void => {
    if (len < 0 || bodyOff + len > payload.length) {
      throw new SqliteParseError("record payload truncated");
    }
  };
  for (const st of serialTypes) {
    if (st === 0) {
      values.push(null);
    } else if (st <= 4) {
      ensureBytes(st);
      values.push(readSignedBE(payload, bodyOff, st));
      bodyOff += st;
    } else if (st === 5) {
      ensureBytes(6);
      values.push(readSignedBE(payload, bodyOff, 6));
      bodyOff += 6;
    } else if (st === 6) {
      ensureBytes(8);
      values.push(readSignedBE(payload, bodyOff, 8));
      bodyOff += 8;
    } else if (st === 7) {
      ensureBytes(8);
      // float64 big-endian
      const view = new DataView(
        payload.buffer,
        payload.byteOffset + bodyOff,
        8,
      );
      values.push(view.getFloat64(0));
      bodyOff += 8;
    } else if (st === 8) {
      values.push(0);
    } else if (st === 9) {
      values.push(1);
    } else if (st >= 12 && st % 2 === 0) {
      // BLOB
      const len = (st - 12) / 2;
      ensureBytes(len);
      values.push(payload.subarray(bodyOff, bodyOff + len));
      bodyOff += len;
    } else if (st >= 13 && st % 2 === 1) {
      // TEXT
      const len = (st - 13) / 2;
      ensureBytes(len);
      values.push(td.decode(payload.subarray(bodyOff, bodyOff + len)));
      bodyOff += len;
    } else {
      // st === 10 or 11 are reserved for internal use; skip defensively.
      values.push(null);
    }
  }
  return { values };
}

function decodeTextDecoderEncoding(
  enc: 1 | 2 | 3,
): "utf-8" | "utf-16le" | "utf-16be" {
  if (enc === 2) return "utf-16le";
  if (enc === 3) return "utf-16be";
  return "utf-8";
}

// ---------- b-tree traversal ----------

const PAGE_INTERIOR_INDEX = 0x02;
const PAGE_LEAF_INDEX = 0x0a;
const PAGE_LEAF_TABLE = 0x0d;
const PAGE_INTERIOR_TABLE = 0x05;

/** A decoded row paired with its b-tree rowid (the cell key). The rowid is
 * needed because an `INTEGER PRIMARY KEY` column is an alias for the rowid:
 * SQLite stores NULL in that column's record slot and the real value lives in
 * the cell's rowid header. Callers that want correct values for such columns
 * must splice the rowid back in. */
interface DecodedRow {
  rowid: number;
  values: unknown[];
}

/**
 * Visit every row from the table b-tree rooted at `rootPgno`, in b-tree key
 * (rowid) order. The visitor form lets callers filter rows without retaining
 * a decoded copy of the entire table first.
 */
function visitTableBtree(
  src: PageSource,
  rootPgno: number,
  textEncoding: 1 | 2 | 3,
  header: DbHeader,
  visit: (row: DecodedRow) => void,
  allowIndexBtree = false,
): void {
  // Hoist one decoder per scan instead of allocating one per cell.
  const td = new TextDecoder(decodeTextDecoderEncoding(textEncoding));
  // Visited-set guards against corrupted interior pages whose child pointer
  // forms a cycle (ancestor → self), which would otherwise recurse until the
  // JS stack overflows. Valid SQLite b-trees are acyclic, so this never trims
  // real data.
  const visited = new Set<number>();
  walk(rootPgno);

  function walk(pgno: number): void {
    if (pgno <= 0 || visited.has(pgno)) return;
    visited.add(pgno);
    const page = src.getPage(pgno);
    // Page 1 has a 100-byte db header before its b-tree header.
    const hdrOff = pgno === 1 ? DB_HEADER_SIZE : 0;
    const pageType = byteAt(page, hdrOff);
    if (pageType === PAGE_INTERIOR_TABLE) {
      walkInteriorTable(page, hdrOff);
    } else if (pageType === PAGE_LEAF_TABLE) {
      walkLeafTable(page, hdrOff);
    } else if (allowIndexBtree && pageType === PAGE_INTERIOR_INDEX) {
      walkInteriorIndex(page, hdrOff);
    } else if (allowIndexBtree && pageType === PAGE_LEAF_INDEX) {
      walkLeafIndex(page, hdrOff);
    } else {
      // Not a supported b-tree page. Silently skip — a corrupted root page
      // yields no rows rather than crashing.
    }
  }

  function walkInteriorTable(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 12; // interior header is 12 bytes
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const childPgno = readUint32BE(page, cellOff);
      walk(childPgno);
    }
    // Right-most pointer (header bytes 8-11).
    const rightMost = readUint32BE(page, hdrOff + 8);
    if (rightMost !== 0) walk(rightMost);
  }

  function walkLeafTable(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 8; // leaf header is 8 bytes
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const { rowid, values } = decodeLeafCell(page, cellOff, src, header, td);
      visit({ rowid, values });
    }
  }

  function walkInteriorIndex(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 12;
    let synthRowid = 0;
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const childPgno = readUint32BE(page, cellOff);
      walk(childPgno);
      const values = decodeIndexCell(page, cellOff + 4, src, header, td);
      visit({ rowid: synthRowid++, values });
    }
    const rightMost = readUint32BE(page, hdrOff + 8);
    if (rightMost !== 0) walk(rightMost);
  }

  function walkLeafIndex(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 8;
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const values = decodeIndexCell(page, cellOff, src, header, td);
      visit({ rowid: i, values });
    }
  }
}

/** Reassemble a cell payload (table leaf or index cell), following overflow
 * page chains when the payload spills past the page. */
function decodePayload(
  page: Uint8Array,
  payloadStart: number,
  payloadLen: number,
  isIndexCell: boolean,
  src: PageSource,
  header: DbHeader,
  td: InstanceType<typeof TextDecoder>,
): unknown[] {
  // Bound payload length against the declared DB size (or a generous floor when
  // dbSizePages is 0 in header-only synthetic DBs) so a corrupted varint cannot
  // trigger a multi-gigabyte Uint8Array OOM crash.
  const maxReasonableBytes = Math.max(
    header.pageSize * Math.max(header.dbSizePages, 1),
    64 * 1024 * 1024,
  );
  if (payloadLen < 0 || payloadLen > maxReasonableBytes) {
    throw new SqliteParseError(`corrupt cell payload length ${payloadLen}`);
  }
  // Overflow math (https://www.sqlite.org/fileformat2.html §1.6).
  const usableSize = header.pageSize - header.reservedBytes;
  const maxLocal = isIndexCell
    ? Math.floor(((usableSize - 12) * 64) / 255) - 23
    : usableSize - 35;
  const minLocal = Math.floor(((usableSize - 12) * 32) / 255) - 23;
  let localBytes: number;
  let overflowPgno: number | null = null;
  if (payloadLen <= maxLocal) {
    localBytes = payloadLen;
  } else {
    const k = minLocal + ((payloadLen - minLocal) % (usableSize - 4));
    localBytes = k <= maxLocal ? k : minLocal;
    if (payloadStart + localBytes + 4 > page.length) {
      throw new SqliteParseError("truncated cell overflow pointer");
    }
    overflowPgno = readUint32BE(page, payloadStart + localBytes);
  }
  if (localBytes < 0 || payloadStart + localBytes > page.length) {
    throw new SqliteParseError("truncated cell local payload");
  }

  let payload: Uint8Array;
  if (overflowPgno === null) {
    payload = page.subarray(payloadStart, payloadStart + localBytes);
  } else {
    const full = new Uint8Array(payloadLen);
    full.set(page.subarray(payloadStart, payloadStart + localBytes), 0);
    let written = localBytes;
    let nextPgno = overflowPgno;
    let guard = 0;
    while (nextPgno !== 0 && written < payloadLen && guard < 100000) {
      guard++;
      const ovPage = src.getPage(nextPgno);
      const nextPage = readUint32BE(ovPage, 0);
      const chunkLen = Math.min(payloadLen - written, usableSize - 4);
      if (4 + chunkLen > ovPage.length) {
        throw new SqliteParseError("truncated overflow page payload");
      }
      full.set(ovPage.subarray(4, 4 + chunkLen), written);
      written += chunkLen;
      nextPgno = nextPage;
    }
    if (written < payloadLen) {
      throw new SqliteParseError("incomplete overflow page chain");
    }
    payload = full;
  }

  return decodeRecord(payload, td).values;
}

function decodeIndexCell(
  page: Uint8Array,
  curStart: number,
  src: PageSource,
  header: DbHeader,
  td: InstanceType<typeof TextDecoder>,
): unknown[] {
  const payloadLenInfo = readVarint(page, curStart);
  return decodePayload(
    page,
    payloadLenInfo.next,
    payloadLenInfo.value,
    true,
    src,
    header,
    td,
  );
}

/** Decode a table b-tree leaf cell (payloadLen | rowid | payload). */
function decodeLeafCell(
  page: Uint8Array,
  cellOff: number,
  src: PageSource,
  header: DbHeader,
  td: InstanceType<typeof TextDecoder>,
): DecodedRow {
  let cur = cellOff;
  const payloadLenInfo = readVarint(page, cur);
  cur = payloadLenInfo.next;
  const rowidInfo = readVarint(page, cur);
  cur = rowidInfo.next;
  const values = decodePayload(
    page,
    cur,
    payloadLenInfo.value,
    false,
    src,
    header,
    td,
  );
  return { rowid: rowidInfo.value, values };
}

// ---------- column-name recovery from CREATE TABLE sql ----------

interface ParsedColumnDef {
  name: string;
  rawSegment: string;
  defaultValue: unknown;
  isIntegerType: boolean;
  isInlinePrimaryKey: boolean;
  isInlinePrimaryKeyDesc: boolean;
}

interface ParsedTableSchema {
  columns: ParsedColumnDef[];
  tablePrimaryKeyCols: string[];
}

/** Single-pass quote-aware SQL comment stripper replacing `-- ...` and
 * `/* ... *\/` outside quotes/brackets with spaces (newlines preserved). */
function stripSqlComments(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i = i < sql.length ? i + 2 : sql.length;
      out += " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < sql.length) {
        const cur = sql[i];
        out += cur;
        if (cur === quote) {
          if (sql[i + 1] === quote) {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      while (i < sql.length) {
        const cur = sql[i];
        out += cur;
        i++;
        if (cur === "]") break;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Replace SQL comments and quoted string/identifier literals with spaces
 * when scanning for structural keywords (e.g. `PRIMARY KEY`, `WITHOUT ROWID`). */
function stripSqlLiterals(sql: string): string {
  return stripSqlComments(sql).replace(
    /'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
    " ",
  );
}

/** Find the matching top-level `(` ... `)` body inside comment-stripped SQL,
 * ignoring parens inside string literals or quoted identifiers. */
function findTableBodyRange(cleaned: string): { open: number; close: number } | null {
  let open = -1;
  let close = -1;
  let depth = 0;
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < cleaned.length) {
        if (cleaned[i] === quote) {
          if (cleaned[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < cleaned.length && cleaned[i] !== "]") i++;
      i++;
      continue;
    }
    if (ch === "(") {
      if (open < 0) open = i;
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
      if (depth === 0 && open >= 0) {
        close = i;
        break;
      }
    }
    i++;
  }
  if (open < 0 || close <= open) return null;
  return { open, close };
}

/** Split on commas outside parentheses and outside quotes/brackets. */
function splitTopLevelCommas(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < body.length) {
        if (body[i] === quote) {
          if (body[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < body.length && body[i] !== "]") i++;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  out.push(body.slice(start));
  return out;
}

/** Parse the leading identifier token (and its end index), unescaping doubled
 * delimiters (`""` → `"`, `` `` `` → `` ` ``). */
function firstIdentifierToken(
  piece: string,
): { value: string; end: number } | null {
  let i = 0;
  while (i < piece.length && /\s/.test(piece[i] ?? "")) i++;
  if (i >= piece.length) return null;
  const ch = piece[i];
  if (ch === '"' || ch === "`") {
    const quote = ch;
    let value = "";
    i++;
    while (i < piece.length) {
      const cur = piece[i];
      if (cur === quote) {
        if (piece[i + 1] === quote) {
          value += quote;
          i += 2;
          continue;
        }
        return { value, end: i + 1 };
      }
      value += cur;
      i++;
    }
    return null;
  }
  if (ch === "[") {
    const close = piece.indexOf("]", i + 1);
    if (close < 0) return null;
    return { value: piece.slice(i + 1, close), end: close + 1 };
  }
  const match = piece.slice(i).match(/^([A-Za-z_][A-Za-z0-9_$]*)/);
  if (!match?.[1]) return null;
  return { value: match[1], end: i + match[1].length };
}

function isConstraintKeyword(id: string): boolean {
  return /^(primary|unique|check|foreign|constraint)$/i.test(id);
}

/** Extract a literal SQL `DEFAULT` value (string, number, or null). Dynamic
 * expressions like `CURRENT_TIMESTAMP` or `(expr)` fall back to `null`. */
function parseDefaultLiteral(restAfterIdent: string): unknown {
  const sanitized = stripSqlLiterals(restAfterIdent);
  const m = sanitized.match(/\bdefault\b/i);
  if (m?.index === undefined) return null;
  // Locate the matching `DEFAULT` keyword in the raw (comment-stripped) text.
  let idx = 0;
  while (idx < restAfterIdent.length) {
    const ch = restAfterIdent[idx];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      idx++;
      while (idx < restAfterIdent.length) {
        if (restAfterIdent[idx] === quote) {
          if (restAfterIdent[idx + 1] === quote) {
            idx += 2;
            continue;
          }
          idx++;
          break;
        }
        idx++;
      }
      continue;
    }
    if (ch === "[") {
      const close = restAfterIdent.indexOf("]", idx + 1);
      idx = close < 0 ? restAfterIdent.length : close + 1;
      continue;
    }
    const kw = restAfterIdent.slice(idx).match(/^default(?![A-Za-z0-9_$])/i);
    if (kw) {
      const prev = idx > 0 ? restAfterIdent[idx - 1] ?? "" : "";
      if (!/[A-Za-z0-9_$]/.test(prev)) {
        const afterKw = restAfterIdent.slice(idx + kw[0].length).trimStart();
        if (afterKw.startsWith("'")) {
          let s = "";
          let j = 1;
          while (j < afterKw.length) {
            if (afterKw[j] === "'") {
              if (afterKw[j + 1] === "'") {
                s += "'";
                j += 2;
                continue;
              }
              return s;
            }
            s += afterKw[j];
            j++;
          }
          return null;
        }
        if (/^null\b/i.test(afterKw)) return null;
        if (/^true\b/i.test(afterKw)) return 1;
        if (/^false\b/i.test(afterKw)) return 0;
        const numMatch = afterKw.match(
          /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(?![A-Za-z0-9_$])/,
        );
        if (numMatch?.[1]) {
          const parsed = Number(numMatch[1]);
          return Number.isFinite(parsed) ? parsed : null;
        }
        return null;
      }
    }
    idx++;
  }
  return null;
}

/** Parse column definitions and table-level PRIMARY KEY clauses from a
 * `CREATE TABLE` statement using comment- and quote-aware scanning. */
function parseTableSchema(sql: string): ParsedTableSchema | null {
  const cleaned = stripSqlComments(sql);
  const range = findTableBodyRange(cleaned);
  if (!range) return null;
  const body = cleaned.slice(range.open + 1, range.close);

  const columns: ParsedColumnDef[] = [];
  const tablePrimaryKeyCols: string[] = [];

  for (const rawSeg of splitTopLevelCommas(body)) {
    const seg = rawSeg.trim();
    if (!seg) continue;
    const identTok = firstIdentifierToken(seg);
    if (!identTok) continue;
    const ident = identTok.value;

    // Check table-level `[CONSTRAINT name] PRIMARY KEY (...)`
    if (isConstraintKeyword(ident)) {
      const sanitizedSeg = stripSqlLiterals(seg);
      if (
        /^(?:constraint\s+\S+\s+)?primary\s+key\s*\(/i.test(sanitizedSeg) ||
        /^constraint\s+primary\s+key\s*\(/i.test(sanitizedSeg)
      ) {
        const pkRange = findTableBodyRange(seg);
        if (pkRange) {
          const pkBody = seg.slice(pkRange.open + 1, pkRange.close);
          for (const pkPart of splitTopLevelCommas(pkBody)) {
            const trimmedPart = pkPart.trim();
            const pkTok = firstIdentifierToken(trimmedPart);
            if (pkTok && !tablePrimaryKeyCols.includes(pkTok.value)) {
              tablePrimaryKeyCols.push(pkTok.value);
            }
          }
        }
      }
      continue;
    }

    const rest = seg.slice(identTok.end);
    const restNoLit = stripSqlLiterals(rest);
    const typeDecl = restNoLit
      .trimStart()
      .split(
        /\b(?:primary|not|null|unique|check|default|collate|references|generated|as|constraint)\b/i,
        1,
      )[0]
      ?.trim() ?? "";
    const isExactInteger = typeDecl.toLowerCase() === "integer";
    const isInlinePrimaryKey = /\bprimary\s+key\b/i.test(restNoLit);
    const isInlinePrimaryKeyDesc =
      isInlinePrimaryKey && /\bprimary\s+key\s+desc\b/i.test(restNoLit);

    columns.push({
      name: ident,
      rawSegment: seg,
      defaultValue: parseDefaultLiteral(rest),
      isIntegerType: Boolean(isExactInteger),
      isInlinePrimaryKey,
      isInlinePrimaryKeyDesc,
    });
  }

  return columns.length ? { columns, tablePrimaryKeyCols } : null;
}

/**
 * Best-effort column-name extractor for `CREATE TABLE name (col1 TYPE, col2, ...)`.
 * Returns the list of column names in order, or `null` when parsing fails (the
 * caller then falls back to `col0`, `col1`, ...).
 */
function parseColumnNames(sql: string): string[] | null {
  const schema = parseTableSchema(sql);
  return schema ? schema.columns.map((c) => c.name) : null;
}

function isWithoutRowidTable(sql: string): boolean {
  if (!sql) return false;
  const cleaned = stripSqlLiterals(sql);
  const close = cleaned.lastIndexOf(")");
  if (close < 0) return false;
  const tail = cleaned.slice(close + 1);
  return /\bwithout\s+rowid\b/i.test(tail);
}

/** Return stored record column order for a `WITHOUT ROWID` table: PRIMARY KEY
 * columns in PK declaration order first, followed by remaining columns in
 * declaration order (matches `PRAGMA index_xinfo` on the table's autoindex). */
function withoutRowidRecordColumns(
  sql: string,
  declaredColumns: string[] | null,
): string[] | null {
  if (!declaredColumns || !sql) return declaredColumns;
  const schema = parseTableSchema(sql);
  if (!schema) return declaredColumns;

  const pkCols: string[] = [...schema.tablePrimaryKeyCols];
  for (const col of schema.columns) {
    if (col.isInlinePrimaryKey && !pkCols.includes(col.name)) {
      pkCols.push(col.name);
    }
  }
  if (pkCols.length === 0) return declaredColumns;

  const lowerDeclared = new Map(
    declaredColumns.map((col) => [col.toLowerCase(), col]),
  );
  const ordered: string[] = [];
  const used = new Set<string>();
  for (const pk of pkCols) {
    const canonical = lowerDeclared.get(pk.toLowerCase());
    if (canonical && !used.has(canonical)) {
      used.add(canonical);
      ordered.push(canonical);
    }
  }
  for (const col of declaredColumns) {
    if (!used.has(col)) ordered.push(col);
  }
  return ordered;
}

/** Strip `-- line comments` so a comma on the previous line still reveals
 * the next column. Live Devin CLI `CREATE TABLE` SQL uses that layout. */
export function stripSqlLineComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, " ");
}

// ---------- public entry ----------

/**
 * Open a SQLite database file for read-only access. Automatically loads the
 * sibling `<db>-wal` file when present so active WAL-mode databases (e.g.
 * ZCode's running store) return their latest committed data.
 *
 * Throws `SqliteParseError` if `mainPath` is not a SQLite file or is too
 * corrupted to read the header. Adapters should catch and degrade.
 */
export function openSqliteReadOnly(mainPath: string): SqliteReadOnly {
  const snapshot = captureSnapshot(mainPath);
  let closed = false;
  let header: DbHeader;
  let src: PageSource;

  try {
    if (snapshot.mainStamp.size < DB_HEADER_SIZE) {
      throw new SqliteParseError(`db file too small: ${mainPath}`);
    }
    header = parseDbHeader(readMainHeader(snapshot));
    const wal = loadWal(snapshot.walBytes, header.pageSize, snapshot.walIndex);
    src = makePageSource(snapshot, header, wal);
    if (!isMainSnapshotStable(mainPath, snapshot)) {
      throw new SqliteSnapshotUnstableError(mainPath);
    }
  } catch (error) {
    fs.closeSync(snapshot.mainFd);
    throw error instanceof SqliteParseError
      ? error
      : new SqliteParseError(`cannot read db file: ${mainPath}`, error);
  }

  function assertOpen(): void {
    if (closed) throw new SqliteParseError("SQLite reader is closed");
  }

  function assertMainSnapshotStable(): void {
    if (!isMainSnapshotStable(mainPath, snapshot)) {
      throw new SqliteSnapshotUnstableError(mainPath);
    }
  }

  function readStable<T>(read: () => T): T {
    assertOpen();
    try {
      const value = read();
      assertMainSnapshotStable();
      return value;
    } catch (error) {
      if (error instanceof SqliteSnapshotUnstableError) throw error;
      if (!isMainSnapshotStable(mainPath, snapshot)) {
        throw new SqliteSnapshotUnstableError(mainPath);
      }
      throw error instanceof SqliteParseError
        ? error
        : new SqliteParseError(
            `failed reading SQLite snapshot: ${mainPath}`,
            error,
          );
    }
  }

  // Column-name cache: tableName → column list (or null).
  const columnCache = new Map<string, string[] | null>();

  function readSqliteMaster(): SqliteTableInfo[] {
    const tables: SqliteTableInfo[] = [];
    visitTableBtree(src, 1, header.textEncoding, header, ({ values }) => {
      // sqlite_master columns: type, name, tbl_name, rootpage, sql
      const [type, name, _tbl, rootpage, sql] = values as [
        string?,
        string?,
        string?,
        number?,
        string?,
      ];
      if (
        type === "table" &&
        typeof name === "string" &&
        typeof rootpage === "number"
      ) {
        tables.push({ name, rootPgno: rootpage, sql: sql ?? "" });
      }
    });
    return tables;
  }

  function columnsFor(table: SqliteTableInfo): string[] | null {
    const cached = columnCache.get(table.name);
    if (cached !== undefined) return cached;
    const parsed = table.sql ? parseColumnNames(table.sql) : null;
    columnCache.set(table.name, parsed);
    return parsed;
  }

  /** Find the column index that is `INTEGER PRIMARY KEY` (the rowid alias), or
   * -1 if none. SQLite stores NULL in that column's record slot and the real
   * value in the cell rowid; we splice it back so callers see correct values.
   * Per SQLite spec, inline `INTEGER PRIMARY KEY DESC` is NOT a rowid alias,
   * while single-column table-level `PRIMARY KEY (col)` on exact `INTEGER` IS. */
  function rowidAliasIndex(
    schema: ParsedTableSchema | null,
    columns: string[] | null,
  ): number {
    if (!schema || !columns) return -1;
    for (let idx = 0; idx < schema.columns.length; idx++) {
      const col = schema.columns[idx];
      if (!col) continue;
      if (col.isIntegerType && col.isInlinePrimaryKey) {
        return col.isInlinePrimaryKeyDesc ? -1 : idx;
      }
    }
    if (schema.tablePrimaryKeyCols.length === 1) {
      const pkName = schema.tablePrimaryKeyCols[0]?.toLowerCase();
      if (pkName) {
        const idx = schema.columns.findIndex(
          (col) => col.name.toLowerCase() === pkName,
        );
        if (idx >= 0 && schema.columns[idx]?.isIntegerType) {
          return idx;
        }
      }
    }
    return -1;
  }

  return {
    dbPath: mainPath,
    listTables(): SqliteTableInfo[] {
      return readStable(readSqliteMaster);
    },
    scanTable(
      tableName: string,
      predicate?: (row: SqliteRow) => boolean,
    ): SqliteRow[] {
      return readStable(() => {
        let table: SqliteTableInfo | undefined;
        try {
          table = readSqliteMaster().find((t) => t.name === tableName);
          if (!table || table.rootPgno <= 0) return [];
          const schema = table.sql ? parseTableSchema(table.sql) : null;
          const declaredColumns = columnsFor(table);
          const isWithoutRowid = isWithoutRowidTable(table.sql);
          const columns = isWithoutRowid
            ? withoutRowidRecordColumns(table.sql, declaredColumns)
            : declaredColumns;
          const aliasIdx = isWithoutRowid
            ? -1
            : rowidAliasIndex(schema, columns);
          const defaultsByCol = new Map<string, unknown>();
          if (schema) {
            for (const col of schema.columns) {
              defaultsByCol.set(col.name, col.defaultValue);
            }
          }
          const rows: SqliteRow[] = [];
          visitTableBtree(
            src,
            table.rootPgno,
            header.textEncoding,
            header,
            ({ rowid, values }) => {
              const row: SqliteRow = {};
              const totalCols = Math.max(values.length, columns?.length ?? 0);
              for (let i = 0; i < totalCols; i++) {
                const key = columns?.[i] ?? `col${i}`;
                if (i >= values.length) {
                  // ALTER TABLE ADD COLUMN omits trailing columns on older rows.
                  row[key] = defaultsByCol.get(key) ?? null;
                } else if (i === aliasIdx && values[i] === null) {
                  // INTEGER PRIMARY KEY columns store NULL in the record; the real
                  // value is the cell rowid. Splice it in so callers see the integer.
                  row[key] = rowid;
                } else {
                  row[key] = values[i];
                }
              }
              if (!predicate || predicate(row)) rows.push(row);
            },
            isWithoutRowid,
          );
          return rows;
        } catch (error) {
          // Wrap any non-SqliteParseError (e.g. RangeError from a truncated
          // float64, TypeError from a bad cell pointer) so the adapter's single
          // catch on SqliteParseError degrades cleanly instead of crashing CLI.
          throw error instanceof SqliteParseError
            ? error
            : new SqliteParseError(
                `failed reading table "${tableName}"`,
                error,
              );
        }
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      fs.closeSync(snapshot.mainFd);
    },
  };
}

/** Convenience: open + scan + close in one call. Returns [] on any parse error
 * or missing table, never throws. Useful for adapters that already decided to
 * degrade silently. */
export function scanTableSafe(
  mainPath: string,
  tableName: string,
): SqliteRow[] {
  try {
    const db = openSqliteReadOnly(mainPath);
    try {
      return db.scanTable(tableName);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}
