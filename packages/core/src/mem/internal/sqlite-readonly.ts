/**
 * Zero-dependency read-only SQLite file parser.
 *
 * `@mindfoldhq/trellis-core` is intentionally free of runtime dependencies —
 * `better-sqlite3` was tried for the OpenCode adapter and reverted because its
 * native build chain broke `npm install` on Windows + restricted networks. This
 * parser is the minimum viable reader needed by the SQLite `mem` adapters: list
 * tables, scan tables with optional column projection / limit, seek rows by
 * rowid via O(log N) B-tree binary search, and scan matching auxiliary index
 * B-trees by key prefix. It is NOT a SQL engine: no arbitrary WHERE execution
 * and no writes.
 *
 * Scope:
 *   - Database header (page size, db size, text encoding, WAL flag)
 *   - Table b-tree leaf (0x0d) + interior (0x05) traversal and rowid seek
 *   - Index b-tree leaf (0x0a) + interior (0x02) traversal (`WITHOUT ROWID` and
 *     auxiliary non-partial BINARY-collated index prefix scans)
 *   - Record decode for TEXT / INTEGER / NULL / float64 / BLOB with lazy
 *     projected column decoding that skips unneeded overflow page chains
 *   - Cached per-reader `sqlite_master` table + index catalog
 *   - WAL replay: stable main/WAL snapshot, WAL-index `mxFrame` end mark, and
 *     cumulative header/frame checksum verification.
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

export interface SqliteScanOptions {
  /** Columns to decode and emit (case-insensitive match, canonical CREATE TABLE
   * key casing). When omitted, all columns are decoded. Also restricts fields
   * visible to `predicate` so unprojected overflow chains are never read. */
  readonly columns?: readonly string[];
  /** Optional filter evaluated per decoded row; returning false discards it. */
  readonly predicate?: (row: SqliteRow) => boolean;
  /** Stop traversal once this many matching rows have been collected. */
  readonly limit?: number;
}

export interface SqliteReadOnly {
  /** List user tables (type='table') from cached sqlite_master metadata. */
  listTables(): SqliteTableInfo[];
  /** Scan a table by name, yielding rows. Returns [] when the table is missing.
   * Accepts either a legacy predicate function or `SqliteScanOptions`.
   * Throws `SqliteParseError` on structural corruption. */
  scanTable(
    tableName: string,
    predicateOrOptions?: ((row: SqliteRow) => boolean) | SqliteScanOptions,
  ): SqliteRow[];
  /** O(log N) rowid B-tree seek for rowid tables. Returns `undefined` when the
   * table is missing, `WITHOUT ROWID`, or does not contain `rowid`. */
  seekRowid(
    tableName: string,
    rowid: number,
    columns?: readonly string[],
  ): SqliteRow | undefined;
  /** Prefix scan over a matching non-partial, non-expression, BINARY-collated
   * auxiliary index. Returns matching rows ordered by ascending rowid, or
   * `null` when no eligible index exists (caller falls back to `scanTable`). */
  scanIndexPrefix(
    tableName: string,
    indexedColumns: readonly string[],
    keyPrefix: readonly (string | number | null)[],
    columns?: readonly string[],
  ): SqliteRow[] | null;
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

/** Decode a SQLite varint representing a signed 64-bit rowid key.
 * Returns a plain `number` for 1-7 byte non-negative varints (strictly within
 * JS safe integer range) and switches to signed 64-bit `BigInt` only for
 * 8-9 byte varints (including negative rowids). */
function readRowidKey(
  buf: Uint8Array,
  off: number,
): { value: number | bigint; next: number } {
  let num = 0;
  for (let i = 0; i < 7; i++) {
    const byte = byteAt(buf, off + i);
    if (byte < 0x80) {
      num = num * 128 + byte;
      return { value: num, next: off + i + 1 };
    }
    num = num * 128 + (byte & 0x7f);
  }
  let big = BigInt(num);
  const b7 = byteAt(buf, off + 7);
  if (b7 < 0x80) {
    big = (big << 7n) | BigInt(b7);
    return { value: big, next: off + 8 };
  }
  big = (big << 7n) | BigInt(b7 & 0x7f);
  const b8 = byteAt(buf, off + 8);
  big = (big << 8n) | BigInt(b8);
  if (big >= 1n << 63n) big -= 1n << 64n;
  return { value: big, next: off + 9 };
}

function compareRowidKeys(a: number | bigint, b: number | bigint): number {
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const ba = typeof a === "bigint" ? a : BigInt(a);
  const bb = typeof b === "bigint" ? b : BigInt(b);
  return ba < bb ? -1 : ba > bb ? 1 : 0;
}

function readSignedBE64(buf: Uint8Array, off: number, n: number): number | bigint {
  if (n <= 6) return readSignedBE(buf, off, n);
  let val = 0n;
  for (let i = 0; i < n; i++) {
    val = (val << 8n) | BigInt(byteAt(buf, off + i));
  }
  const bits = BigInt(n * 8);
  if (val >= 1n << (bits - 1n)) val -= 1n << bits;
  return val >= -9_007_199_254_740_991n && val <= 9_007_199_254_740_991n
    ? Number(val)
    : val;
}

function serialTypeByteLength(st: number): number {
  if (st === 0 || st === 8 || st === 9 || st === 10 || st === 11) return 0;
  if (st <= 4) return st;
  if (st === 5) return 6;
  if (st === 6 || st === 7) return 8;
  if (st >= 12 && st % 2 === 0) return (st - 12) / 2;
  if (st >= 13 && st % 2 === 1) return (st - 13) / 2;
  return 0;
}

function decodeSerialValue(
  buf: Uint8Array,
  off: number,
  st: number,
  len: number,
  td: InstanceType<typeof TextDecoder>,
): unknown {
  if (st === 0) return null;
  if (st <= 4 || st === 5 || st === 6) return readSignedBE(buf, off, len);
  if (st === 7) {
    const view = new DataView(buf.buffer, buf.byteOffset + off, 8);
    return view.getFloat64(0);
  }
  if (st === 8) return 0;
  if (st === 9) return 1;
  if (st >= 12 && st % 2 === 0) return buf.subarray(off, off + len);
  if (st >= 13 && st % 2 === 1) return td.decode(buf.subarray(off, off + len));
  return null;
}

function compareUnsignedBytes(a: Uint8Array, b: Uint8Array): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

type EncodedIndexKey =
  | { readonly kind: "null" }
  | { readonly kind: "num"; readonly value: number }
  | { readonly kind: "text"; readonly bytes: Uint8Array };

function encodeIndexPrefix(
  keyPrefix: readonly (string | number | null)[],
): EncodedIndexKey[] | null {
  const te = new TextEncoder();
  const out: EncodedIndexKey[] = [];
  for (const val of keyPrefix) {
    if (val === null) {
      out.push({ kind: "null" });
    } else if (typeof val === "number") {
      if (Number.isNaN(val)) return null;
      out.push({ kind: "num", value: val });
    } else if (typeof val === "string") {
      out.push({ kind: "text", bytes: te.encode(val) });
    } else {
      return null;
    }
  }
  return out;
}

function serialTypeSortRank(st: number): number {
  if (st === 0 || st === 10 || st === 11) return 0;
  if (st <= 9) return 1;
  if (st >= 13 && st % 2 === 1) return 2;
  return 3;
}

function compareRawFieldToKey(
  buf: Uint8Array,
  off: number,
  st: number,
  len: number,
  key: EncodedIndexKey,
): number {
  const fieldRank = serialTypeSortRank(st);
  const keyRank = key.kind === "null" ? 0 : key.kind === "num" ? 1 : 2;
  if (fieldRank !== keyRank) return fieldRank < keyRank ? -1 : 1;
  if (key.kind === "null") return 0;
  if (key.kind === "num") {
    let fieldNum: number;
    if (st === 7) {
      const view = new DataView(buf.buffer, buf.byteOffset + off, 8);
      fieldNum = view.getFloat64(0);
    } else if (st === 8) {
      fieldNum = 0;
    } else if (st === 9) {
      fieldNum = 1;
    } else {
      fieldNum = readSignedBE(buf, off, len);
    }
    return fieldNum < key.value ? -1 : fieldNum > key.value ? 1 : 0;
  }
  return compareUnsignedBytes(buf.subarray(off, off + len), key.bytes);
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

  const values: unknown[] = [];
  let bodyOff = headerLen;
  for (const st of serialTypes) {
    const len = serialTypeByteLength(st);
    if (len < 0 || bodyOff + len > payload.length) {
      throw new SqliteParseError("record payload truncated");
    }
    values.push(decodeSerialValue(payload, bodyOff, st, len, td));
    bodyOff += len;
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

interface ColumnProjection {
  readonly maxColIdx: number;
  readonly wantedSet: ReadonlySet<number>;
  readonly sortedIndices: readonly number[];
  readonly keyNames: readonly string[];
  readonly aliasIdx: number;
  readonly columns: readonly string[];
  readonly defaultsByCol: ReadonlyMap<string, unknown>;
}

interface LazyPayloadReader {
  readonly payloadLen: number;
  ensureBytes(needed: number): Uint8Array;
}

function createLazyPayloadReader(
  page: Uint8Array,
  payloadStart: number,
  payloadLen: number,
  isIndexCell: boolean,
  src: PageSource,
  header: DbHeader,
): LazyPayloadReader {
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

  let current = page.subarray(payloadStart, payloadStart + localBytes);
  let full: Uint8Array | null = null;
  let written = localBytes;
  let nextPgno = overflowPgno;
  let guard = 0;

  return {
    payloadLen,
    ensureBytes(needed: number): Uint8Array {
      const target = Math.min(needed, payloadLen);
      if (target <= written) return current;
      if (nextPgno === null || nextPgno === 0) {
        throw new SqliteParseError("incomplete overflow page chain");
      }
      if (full === null) {
        full = new Uint8Array(payloadLen);
        full.set(current, 0);
      }
      while (nextPgno !== 0 && written < target && guard < 100000) {
        guard++;
        const ovPage = src.getPage(nextPgno);
        const following = readUint32BE(ovPage, 0);
        const chunkLen = Math.min(payloadLen - written, usableSize - 4);
        if (4 + chunkLen > ovPage.length) {
          throw new SqliteParseError("truncated overflow page payload");
        }
        full.set(ovPage.subarray(4, 4 + chunkLen), written);
        written += chunkLen;
        nextPgno = following;
      }
      if (written < target) {
        throw new SqliteParseError("incomplete overflow page chain");
      }
      current = full.subarray(0, written);
      return current;
    },
  };
}

/** Decode only projected columns from a cell payload, skipping trailing
 * overflow page chains whenever requested columns end within already-loaded
 * bytes. */
function decodeProjectedRow(
  reader: LazyPayloadReader,
  rowid: number,
  projection: ColumnProjection,
  td: InstanceType<typeof TextDecoder>,
): SqliteRow {
  const row: SqliteRow = {};
  if (projection.sortedIndices.length === 0) return row;

  const probe = reader.ensureBytes(Math.min(9, reader.payloadLen));
  const headerLenInfo = readVarint(probe, 0);
  const headerLen = headerLenInfo.value;
  const headerEnd = headerLenInfo.next;
  if (headerLen < headerEnd || headerLen > reader.payloadLen) {
    throw new SqliteParseError("record header length exceeds payload");
  }
  const headerBuf = reader.ensureBytes(headerLen);

  const wantedEntries: {
    colIdx: number;
    st: number;
    offset: number;
    len: number;
  }[] = [];
  let p = headerEnd;
  let colIdx = 0;
  let bodyOff = headerLen;
  let neededEndOffset = headerLen;
  while (p < headerLen && colIdx <= projection.maxColIdx) {
    const stInfo = readVarint(headerBuf, p);
    if (stInfo.next > headerLen) {
      throw new SqliteParseError("record serial type overflows header");
    }
    const st = stInfo.value;
    const len = serialTypeByteLength(st);
    if (projection.wantedSet.has(colIdx)) {
      if (len > 0) {
        const endOff = bodyOff + len;
        if (endOff > reader.payloadLen) {
          throw new SqliteParseError("record payload truncated");
        }
        neededEndOffset = Math.max(neededEndOffset, endOff);
      }
      wantedEntries.push({ colIdx, st, offset: bodyOff, len });
    }
    bodyOff += len;
    if (bodyOff > reader.payloadLen) {
      throw new SqliteParseError("record payload truncated");
    }
    colIdx += 1;
    p = stInfo.next;
  }

  const buf =
    neededEndOffset > headerLen
      ? reader.ensureBytes(neededEndOffset)
      : headerBuf;

  let entryIdx = 0;
  for (let i = 0; i < projection.sortedIndices.length; i++) {
    const targetIdx = projection.sortedIndices[i];
    const key = projection.keyNames[i];
    if (targetIdx === undefined || key === undefined) continue;
    const entry = wantedEntries[entryIdx];
    if (entry?.colIdx === targetIdx) {
      entryIdx += 1;
      const val =
        targetIdx === projection.aliasIdx && entry.st === 0
          ? rowid
          : decodeSerialValue(buf, entry.offset, entry.st, entry.len, td);
      row[key] = val;
    } else {
      row[key] = projection.defaultsByCol.get(key) ?? null;
    }
  }
  return row;
}

/**
 * Visit every row from the table b-tree rooted at `rootPgno`, in b-tree key
 * (rowid) order. Returning `false` from `visit` stops traversal early.
 */
function visitTableBtree(
  src: PageSource,
  rootPgno: number,
  textEncoding: 1 | 2 | 3,
  header: DbHeader,
  visit: (row: DecodedRow) => boolean,
  allowIndexBtree = false,
): void {
  const td = new TextDecoder(decodeTextDecoderEncoding(textEncoding));
  const visited = new Set<number>();
  let stopped = false;

  walk(rootPgno);

  function walk(pgno: number): void {
    if (stopped || pgno <= 0 || visited.has(pgno)) return;
    visited.add(pgno);
    const page = src.getPage(pgno);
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
    }
  }

  function walkInteriorTable(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 12;
    for (let i = 0; i < ncells; i++) {
      if (stopped) return;
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const childPgno = readUint32BE(page, cellOff);
      walk(childPgno);
    }
    if (stopped) return;
    const rightMost = readUint32BE(page, hdrOff + 8);
    if (rightMost !== 0) walk(rightMost);
  }

  function walkLeafTable(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 8;
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const { rowid, values } = decodeLeafCell(page, cellOff, src, header, td);
      if (visit({ rowid, values }) === false) {
        stopped = true;
        return;
      }
    }
  }

  function walkInteriorIndex(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 12;
    let synthRowid = 0;
    for (let i = 0; i < ncells; i++) {
      if (stopped) return;
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const childPgno = readUint32BE(page, cellOff);
      walk(childPgno);
      if (stopped) return;
      const values = decodeIndexCell(page, cellOff + 4, src, header, td);
      if (visit({ rowid: synthRowid++, values }) === false) {
        stopped = true;
        return;
      }
    }
    if (stopped) return;
    const rightMost = readUint32BE(page, hdrOff + 8);
    if (rightMost !== 0) walk(rightMost);
  }

  function walkLeafIndex(page: Uint8Array, hdrOff: number): void {
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + 8;
    for (let i = 0; i < ncells; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      const values = decodeIndexCell(page, cellOff, src, header, td);
      if (visit({ rowid: i, values }) === false) {
        stopped = true;
        return;
      }
    }
  }
}

/** Visit rows from a table b-tree using a column projection so non-projected
 * overflow page chains are never read. */
function visitTableBtreeProjected(
  src: PageSource,
  rootPgno: number,
  textEncoding: 1 | 2 | 3,
  header: DbHeader,
  projection: ColumnProjection,
  visit: (row: SqliteRow) => boolean,
  allowIndexBtree = false,
): void {
  const td = new TextDecoder(decodeTextDecoderEncoding(textEncoding));
  const visited = new Set<number>();
  let stopped = false;

  walk(rootPgno);

  function walk(pgno: number): void {
    if (stopped || pgno <= 0 || visited.has(pgno)) return;
    visited.add(pgno);
    const page = src.getPage(pgno);
    const hdrOff = pgno === 1 ? DB_HEADER_SIZE : 0;
    const pageType = byteAt(page, hdrOff);
    if (pageType === PAGE_INTERIOR_TABLE) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 12;
      for (let i = 0; i < ncells; i++) {
        if (stopped) return;
        const cellOff = readUint16BE(page, cellPtrStart + i * 2);
        walk(readUint32BE(page, cellOff));
      }
      if (!stopped) {
        const rightMost = readUint32BE(page, hdrOff + 8);
        if (rightMost !== 0) walk(rightMost);
      }
    } else if (pageType === PAGE_LEAF_TABLE) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 8;
      for (let i = 0; i < ncells; i++) {
        const cellOff = readUint16BE(page, cellPtrStart + i * 2);
        const payloadLenInfo = readVarint(page, cellOff);
        const rowidInfo = readRowidKey(page, payloadLenInfo.next);
        const reader = createLazyPayloadReader(
          page,
          rowidInfo.next,
          payloadLenInfo.value,
          false,
          src,
          header,
        );
        const row = decodeProjectedRow(
          reader,
          typeof rowidInfo.value === "bigint"
            ? Number(rowidInfo.value)
            : rowidInfo.value,
          projection,
          td,
        );
        if (visit(row) === false) {
          stopped = true;
          return;
        }
      }
    } else if (allowIndexBtree && pageType === PAGE_INTERIOR_INDEX) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 12;
      for (let i = 0; i < ncells; i++) {
        if (stopped) return;
        const cellOff = readUint16BE(page, cellPtrStart + i * 2);
        walk(readUint32BE(page, cellOff));
        if (stopped) return;
        const payloadLenInfo = readVarint(page, cellOff + 4);
        const reader = createLazyPayloadReader(
          page,
          payloadLenInfo.next,
          payloadLenInfo.value,
          true,
          src,
          header,
        );
        const row = decodeProjectedRow(reader, 0, projection, td);
        if (visit(row) === false) {
          stopped = true;
          return;
        }
      }
      if (!stopped) {
        const rightMost = readUint32BE(page, hdrOff + 8);
        if (rightMost !== 0) walk(rightMost);
      }
    } else if (allowIndexBtree && pageType === PAGE_LEAF_INDEX) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 8;
      for (let i = 0; i < ncells; i++) {
        const cellOff = readUint16BE(page, cellPtrStart + i * 2);
        const payloadLenInfo = readVarint(page, cellOff);
        const reader = createLazyPayloadReader(
          page,
          payloadLenInfo.next,
          payloadLenInfo.value,
          true,
          src,
          header,
        );
        const row = decodeProjectedRow(reader, i, projection, td);
        if (visit(row) === false) {
          stopped = true;
          return;
        }
      }
    }
  }
}

/** O(log N) binary search down a rowid table B-tree (`0x05` interior / `0x0d` leaf). */
function seekTableBtreeRowid(
  src: PageSource,
  rootPgno: number,
  targetRowid: number | bigint,
  header: DbHeader,
  td: InstanceType<typeof TextDecoder>,
  projection?: ColumnProjection,
): { rowid: number; values?: unknown[]; row?: SqliteRow } | undefined {
  const visited = new Set<number>();
  let pgno = rootPgno;

  while (pgno > 0 && !visited.has(pgno)) {
    visited.add(pgno);
    const page = src.getPage(pgno);
    const hdrOff = pgno === 1 ? DB_HEADER_SIZE : 0;
    const pageType = byteAt(page, hdrOff);

    if (pageType === PAGE_INTERIOR_TABLE) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 12;
      if (cellPtrStart + ncells * 2 > page.length) {
        throw new SqliteParseError("truncated table interior cell pointers");
      }
      let lo = 0;
      let hi = ncells;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const cellOff = readUint16BE(page, cellPtrStart + mid * 2);
        if (cellOff + 4 >= page.length) {
          throw new SqliteParseError("truncated table interior cell");
        }
        const keyInfo = readRowidKey(page, cellOff + 4);
        if (compareRowidKeys(keyInfo.value, targetRowid) < 0) {
          lo = mid + 1;
        } else {
          hi = mid;
        }
      }
      if (lo < ncells) {
        const cellOff = readUint16BE(page, cellPtrStart + lo * 2);
        pgno = readUint32BE(page, cellOff);
      } else {
        pgno = readUint32BE(page, hdrOff + 8);
      }
      continue;
    }

    if (pageType === PAGE_LEAF_TABLE) {
      const ncells = readUint16BE(page, hdrOff + 3);
      const cellPtrStart = hdrOff + 8;
      if (cellPtrStart + ncells * 2 > page.length) {
        throw new SqliteParseError("truncated table leaf cell pointers");
      }
      let lo = 0;
      let hi = ncells - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const cellOff = readUint16BE(page, cellPtrStart + mid * 2);
        if (cellOff >= page.length) {
          throw new SqliteParseError("truncated table leaf cell");
        }
        const payloadLenInfo = readVarint(page, cellOff);
        const rowidInfo = readRowidKey(page, payloadLenInfo.next);
        const cmp = compareRowidKeys(rowidInfo.value, targetRowid);
        if (cmp === 0) {
          const jsRowid =
            typeof rowidInfo.value === "bigint"
              ? Number(rowidInfo.value)
              : rowidInfo.value;
          const reader = createLazyPayloadReader(
            page,
            rowidInfo.next,
            payloadLenInfo.value,
            false,
            src,
            header,
          );
          if (projection) {
            return {
              rowid: jsRowid,
              row: decodeProjectedRow(reader, jsRowid, projection, td),
            };
          }
          const payload = reader.ensureBytes(reader.payloadLen);
          return {
            rowid: jsRowid,
            values: decodeRecord(payload, td).values,
          };
        }
        if (cmp < 0) lo = mid + 1;
        else hi = mid - 1;
      }
      return undefined;
    }

    return undefined;
  }

  return undefined;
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
  const reader = createLazyPayloadReader(
    page,
    payloadStart,
    payloadLen,
    isIndexCell,
    src,
    header,
  );
  return decodeRecord(reader.ensureBytes(reader.payloadLen), td).values;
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
  const payloadLenInfo = readVarint(page, cellOff);
  const rowidInfo = readRowidKey(page, payloadLenInfo.next);
  const values = decodePayload(
    page,
    rowidInfo.next,
    payloadLenInfo.value,
    false,
    src,
    header,
    td,
  );
  return {
    rowid:
      typeof rowidInfo.value === "bigint"
        ? Number(rowidInfo.value)
        : rowidInfo.value,
    values,
  };
}

/** Compare an index cell's leading columns against `encodedPrefix`.
 * Only decodes the trailing rowid when the entire prefix matches. */
function probeIndexCell(
  page: Uint8Array,
  payloadStartOffset: number,
  src: PageSource,
  header: DbHeader,
  indexColumns: readonly ParsedIndexColumn[],
  encodedPrefix: readonly EncodedIndexKey[],
): { cmp: number; rowid?: number | bigint } {
  if (payloadStartOffset >= page.length) {
    throw new SqliteParseError("truncated index cell");
  }
  const payloadLenInfo = readVarint(page, payloadStartOffset);
  const reader = createLazyPayloadReader(
    page,
    payloadLenInfo.next,
    payloadLenInfo.value,
    true,
    src,
    header,
  );
  const probe = reader.ensureBytes(Math.min(9, reader.payloadLen));
  const headerLenInfo = readVarint(probe, 0);
  const headerLen = headerLenInfo.value;
  const headerEnd = headerLenInfo.next;
  if (headerLen < headerEnd || headerLen > reader.payloadLen) {
    throw new SqliteParseError("index record header length exceeds payload");
  }
  const headerBuf = reader.ensureBytes(headerLen);

  const serialTypes: number[] = [];
  const offsets: number[] = [];
  const lengths: number[] = [];
  let p = headerEnd;
  let bodyOff = headerLen;
  while (p < headerLen) {
    const stInfo = readVarint(headerBuf, p);
    if (stInfo.next > headerLen) {
      throw new SqliteParseError("index record serial type overflows header");
    }
    const st = stInfo.value;
    const len = serialTypeByteLength(st);
    if (bodyOff + len > reader.payloadLen) {
      throw new SqliteParseError("index record payload truncated");
    }
    serialTypes.push(st);
    offsets.push(bodyOff);
    lengths.push(len);
    bodyOff += len;
    p = stInfo.next;
  }

  if (serialTypes.length < encodedPrefix.length + 1) {
    throw new SqliteParseError("index record shorter than prefix + rowid");
  }

  for (let i = 0; i < encodedPrefix.length; i++) {
    const st = serialTypes[i];
    const off = offsets[i];
    const len = lengths[i];
    const key = encodedPrefix[i];
    const idxCol = indexColumns[i];
    if (
      st === undefined ||
      off === undefined ||
      len === undefined ||
      !key ||
      !idxCol
    ) {
      throw new SqliteParseError("corrupt index record prefix slot");
    }
    const colBuf =
      len > 0 && off + len > headerLen
        ? reader.ensureBytes(off + len)
        : headerBuf;
    const rawCmp = compareRawFieldToKey(colBuf, off, st, len, key);
    if (rawCmp !== 0) {
      return { cmp: idxCol.desc ? -rawCmp : rawCmp };
    }
  }

  const lastIdx = serialTypes.length - 1;
  const rowidSt = serialTypes[lastIdx];
  const rowidOff = offsets[lastIdx];
  const rowidLen = lengths[lastIdx];
  if (rowidSt === undefined || rowidOff === undefined || rowidLen === undefined) {
    throw new SqliteParseError("missing trailing rowid in index record");
  }
  const rowidBuf =
    rowidLen > 0 && rowidOff + rowidLen > headerLen
      ? reader.ensureBytes(rowidOff + rowidLen)
      : headerBuf;
  let rowid: number | bigint;
  if (rowidSt === 8) {
    rowid = 0;
  } else if (rowidSt === 9) {
    rowid = 1;
  } else if (rowidSt >= 1 && rowidSt <= 6) {
    rowid = readSignedBE64(rowidBuf, rowidOff, rowidLen);
  } else {
    throw new SqliteParseError("invalid trailing rowid serial type in index");
  }
  return { cmp: 0, rowid };
}

/** Range binary search over an auxiliary index B-tree (`0x02`/`0x0a`),
 * collecting all trailing rowids whose leading columns match `encodedPrefix`. */
function collectIndexPrefixRowids(
  src: PageSource,
  rootPgno: number,
  header: DbHeader,
  indexColumns: readonly ParsedIndexColumn[],
  encodedPrefix: readonly EncodedIndexKey[],
): (number | bigint)[] {
  const visited = new Set<number>();
  const rowids: (number | bigint)[] = [];

  walkRange(rootPgno);
  return rowids;

  function walkRange(pgno: number): void {
    if (pgno <= 0 || visited.has(pgno)) return;
    visited.add(pgno);
    const page = src.getPage(pgno);
    const hdrOff = pgno === 1 ? DB_HEADER_SIZE : 0;
    const pageType = byteAt(page, hdrOff);
    if (pageType !== PAGE_INTERIOR_INDEX && pageType !== PAGE_LEAF_INDEX) {
      return;
    }
    const isInterior = pageType === PAGE_INTERIOR_INDEX;
    const ncells = readUint16BE(page, hdrOff + 3);
    const cellPtrStart = hdrOff + (isInterior ? 12 : 8);
    if (cellPtrStart + ncells * 2 > page.length) {
      throw new SqliteParseError("truncated index cell pointers");
    }

    const probeAt = (idx: number): { cmp: number; rowid?: number | bigint } => {
      const cellOff = readUint16BE(page, cellPtrStart + idx * 2);
      return probeIndexCell(
        page,
        isInterior ? cellOff + 4 : cellOff,
        src,
        header,
        indexColumns,
        encodedPrefix,
      );
    };

    // lowerBound: first cell with cmp >= 0
    let lo = 0;
    let hi = ncells;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (probeAt(mid).cmp < 0) lo = mid + 1;
      else hi = mid;
    }
    const first = lo;

    // upperBound: first cell with cmp > 0 (starting at `first`)
    lo = first;
    hi = ncells;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (probeAt(mid).cmp <= 0) lo = mid + 1;
      else hi = mid;
    }
    const end = lo;

    if (!isInterior) {
      for (let i = first; i < end; i++) {
        const res = probeAt(i);
        if (res.rowid !== undefined) rowids.push(res.rowid);
      }
      return;
    }

    for (let i = first; i < end; i++) {
      const cellOff = readUint16BE(page, cellPtrStart + i * 2);
      walkRange(readUint32BE(page, cellOff));
      const res = probeAt(i);
      if (res.rowid !== undefined) rowids.push(res.rowid);
    }
    if (end < ncells) {
      const cellOff = readUint16BE(page, cellPtrStart + end * 2);
      walkRange(readUint32BE(page, cellOff));
    } else {
      const rightMost = readUint32BE(page, hdrOff + 8);
      if (rightMost !== 0) walkRange(rightMost);
    }
  }
}

// ---------- column-name recovery from CREATE TABLE sql ----------

interface ParsedColumnDef {
  name: string;
  rawSegment: string;
  defaultValue: unknown;
  isIntegerType: boolean;
  isInlinePrimaryKey: boolean;
  isInlinePrimaryKeyDesc: boolean;
  hasNonBinaryCollation: boolean;
}

interface ParsedTableSchema {
  columns: ParsedColumnDef[];
  tablePrimaryKeyCols: string[];
}

interface ParsedIndexColumn {
  name: string;
  desc: boolean;
}

interface ParsedIndexMeta {
  name: string;
  tblName: string;
  rootPgno: number;
  columns: ParsedIndexColumn[];
}

interface MasterCatalog {
  tables: SqliteTableInfo[];
  tablesByName: Map<string, SqliteTableInfo>;
  indexesByTableLower: Map<string, ParsedIndexMeta[]>;
}

interface ParsedTableMeta {
  table: SqliteTableInfo;
  schema: ParsedTableSchema | null;
  columns: string[] | null;
  isWithoutRowid: boolean;
  aliasIdx: number;
  defaultsByCol: Map<string, unknown>;
  colIndexByNameLower: Map<string, number>;
  colHasNonBinaryCollationLower: Set<string>;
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
    const hasNonBinaryCollation = /\bcollate\b(?!\s+binary\b)/i.test(
      restNoLit,
    );

    columns.push({
      name: ident,
      rawSegment: seg,
      defaultValue: parseDefaultLiteral(rest),
      isIntegerType: Boolean(isExactInteger),
      isInlinePrimaryKey,
      isInlinePrimaryKeyDesc,
      hasNonBinaryCollation,
    });
  }

  return columns.length ? { columns, tablePrimaryKeyCols } : null;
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

function unquoteIdent(raw: string): string {
  const tok = firstIdentifierToken(raw);
  return tok ? tok.value : raw;
}

/** Parse a `CREATE [UNIQUE] INDEX` statement for plain, non-partial,
 * BINARY-collated column indexes. Returns `null` for partial (`WHERE`),
 * expression, or non-BINARY collated indexes so callers fall back safely. */
function parseIndexDefinition(
  name: string,
  tblName: string,
  rootPgno: number,
  sql: string,
): ParsedIndexMeta | null {
  if (!sql || rootPgno <= 0) return null;
  const cleaned = stripSqlComments(sql);
  const range = findTableBodyRange(cleaned);
  if (!range) return null;

  const prefix = stripSqlLiterals(cleaned.slice(0, range.open));
  if (
    !/^\s*create\s+(?:unique\s+)?index\b/i.test(prefix) ||
    !/\bon\b/i.test(prefix)
  ) {
    return null;
  }

  const tail = stripSqlLiterals(cleaned.slice(range.close + 1));
  if (/\bwhere\b/i.test(tail)) return null;

  const body = cleaned.slice(range.open + 1, range.close);
  const rawParts = splitTopLevelCommas(body);
  if (rawParts.length === 0) return null;

  const columns: ParsedIndexColumn[] = [];
  for (const rawPart of rawParts) {
    const trimmed = rawPart.trim();
    if (!trimmed) return null;
    const identTok = firstIdentifierToken(trimmed);
    if (!identTok) return null;
    let rest = trimmed.slice(identTok.end).trim();

    const collateMatch = rest.match(
      /^collate\s+([A-Za-z_][A-Za-z0-9_$]*|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\])\s*/i,
    );
    if (collateMatch?.[1]) {
      if (unquoteIdent(collateMatch[1]).toLowerCase() !== "binary") {
        return null;
      }
      rest = rest.slice(collateMatch[0].length);
    }

    let desc = false;
    if (rest.length > 0) {
      if (/^asc$/i.test(rest)) {
        desc = false;
      } else if (/^desc$/i.test(rest)) {
        desc = true;
      } else {
        // Expression suffix (e.g. `col + 1`, `func(col)`, `col || 'x'`).
        return null;
      }
    }

    columns.push({ name: identTok.value, desc });
  }

  return columns.length > 0 ? { name, tblName, rootPgno, columns } : null;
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

  // Per-reader snapshot-immutable caches for sqlite_master and parsed table schemas.
  let catalogCache: MasterCatalog | null = null;
  const tableMetaCache = new Map<string, ParsedTableMeta>();

  function getCatalog(): MasterCatalog {
    if (catalogCache !== null) return catalogCache;
    const tables: SqliteTableInfo[] = [];
    const tablesByName = new Map<string, SqliteTableInfo>();
    const indexesByTableLower = new Map<string, ParsedIndexMeta[]>();
    visitTableBtree(src, 1, header.textEncoding, header, ({ values }) => {
      // sqlite_master columns: type, name, tbl_name, rootpage, sql
      const [type, name, tblName, rootpage, sql] = values as [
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
        const info: SqliteTableInfo = { name, rootPgno: rootpage, sql: sql ?? "" };
        tables.push(info);
        tablesByName.set(name, info);
      } else if (
        type === "index" &&
        typeof name === "string" &&
        typeof tblName === "string" &&
        typeof rootpage === "number" &&
        rootpage > 0 &&
        typeof sql === "string"
      ) {
        const parsed = parseIndexDefinition(name, tblName, rootpage, sql);
        if (parsed) {
          const key = tblName.toLowerCase();
          let list = indexesByTableLower.get(key);
          if (!list) {
            list = [];
            indexesByTableLower.set(key, list);
          }
          list.push(parsed);
        }
      }
      return true;
    });
    catalogCache = { tables, tablesByName, indexesByTableLower };
    return catalogCache;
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

  function getTableMeta(table: SqliteTableInfo): ParsedTableMeta {
    const cached = tableMetaCache.get(table.name);
    if (cached) return cached;
    const schema = table.sql ? parseTableSchema(table.sql) : null;
    const declaredColumns = schema ? schema.columns.map((c) => c.name) : null;
    const isWithoutRowid = isWithoutRowidTable(table.sql);
    const columns = isWithoutRowid
      ? withoutRowidRecordColumns(table.sql, declaredColumns)
      : declaredColumns;
    const aliasIdx = isWithoutRowid ? -1 : rowidAliasIndex(schema, columns);
    const defaultsByCol = new Map<string, unknown>();
    const colHasNonBinaryCollationLower = new Set<string>();
    if (schema) {
      for (const col of schema.columns) {
        defaultsByCol.set(col.name, col.defaultValue);
        if (col.hasNonBinaryCollation) {
          colHasNonBinaryCollationLower.add(col.name.toLowerCase());
        }
      }
    }
    const colIndexByNameLower = new Map<string, number>();
    if (columns) {
      for (let i = 0; i < columns.length; i++) {
        const name = columns[i];
        if (name !== undefined) colIndexByNameLower.set(name.toLowerCase(), i);
      }
    }
    const meta: ParsedTableMeta = {
      table,
      schema,
      columns,
      isWithoutRowid,
      aliasIdx,
      defaultsByCol,
      colIndexByNameLower,
      colHasNonBinaryCollationLower,
    };
    tableMetaCache.set(table.name, meta);
    return meta;
  }

  function buildProjection(
    meta: ParsedTableMeta,
    requestedColumns: readonly string[] | undefined,
  ): ColumnProjection | null {
    if (!requestedColumns || !meta.columns) return null;
    const wantedSet = new Set<number>();
    const sortedIndices: number[] = [];
    for (const rawName of requestedColumns) {
      const idx = meta.colIndexByNameLower.get(rawName.toLowerCase());
      if (idx !== undefined && !wantedSet.has(idx)) {
        wantedSet.add(idx);
        sortedIndices.push(idx);
      }
    }
    sortedIndices.sort((a, b) => a - b);
    const keyNames = sortedIndices.map(
      (idx) => meta.columns?.[idx] ?? `col${idx}`,
    );
    const maxColIdx =
      sortedIndices.length > 0
        ? (sortedIndices[sortedIndices.length - 1] ?? -1)
        : -1;
    return {
      maxColIdx,
      wantedSet,
      sortedIndices,
      keyNames,
      aliasIdx: meta.aliasIdx,
      columns: meta.columns,
      defaultsByCol: meta.defaultsByCol,
    };
  }

  function materializeFullRow(
    meta: ParsedTableMeta,
    rowid: number,
    values: unknown[],
    requestedColumns?: readonly string[],
  ): SqliteRow {
    const row: SqliteRow = {};
    const requestedSet =
      requestedColumns && !meta.columns
        ? new Set(requestedColumns.map((c) => c.toLowerCase()))
        : null;
    const totalCols = Math.max(values.length, meta.columns?.length ?? 0);
    for (let i = 0; i < totalCols; i++) {
      const key = meta.columns?.[i] ?? `col${i}`;
      if (requestedSet && !requestedSet.has(key.toLowerCase())) continue;
      if (i >= values.length) {
        row[key] = meta.defaultsByCol.get(key) ?? null;
      } else if (i === meta.aliasIdx && values[i] === null) {
        row[key] = rowid;
      } else {
        row[key] = values[i];
      }
    }
    return row;
  }

  function wrapTableError(tableName: string, error: unknown): never {
    // Wrap any non-SqliteParseError (e.g. RangeError from a truncated
    // float64, TypeError from a bad cell pointer) so the adapter's single
    // catch on SqliteParseError degrades cleanly instead of crashing CLI.
    throw error instanceof SqliteParseError
      ? error
      : new SqliteParseError(`failed reading table "${tableName}"`, error);
  }

  function findMatchingIndex(
    meta: ParsedTableMeta,
    indexedColumns: readonly string[],
    keyPrefixLen: number,
  ): ParsedIndexMeta | null {
    const candidates = getCatalog().indexesByTableLower.get(
      meta.table.name.toLowerCase(),
    );
    if (!candidates || candidates.length === 0) return null;
    const wantedLower = indexedColumns.map((c) => c.toLowerCase());
    let best: ParsedIndexMeta | null = null;
    for (const idx of candidates) {
      if (idx.columns.length < wantedLower.length) continue;
      if (idx.columns.length < keyPrefixLen) continue;
      let matches = true;
      for (let i = 0; i < wantedLower.length; i++) {
        const col = idx.columns[i];
        if (col?.name.toLowerCase() !== wantedLower[i]) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      if (
        idx.columns.some((col) =>
          meta.colHasNonBinaryCollationLower.has(col.name.toLowerCase()),
        )
      ) {
        continue;
      }
      if (!best || idx.columns.length < best.columns.length) {
        best = idx;
      }
    }
    return best;
  }

  return {
    dbPath: mainPath,
    listTables(): SqliteTableInfo[] {
      return readStable(() => getCatalog().tables.slice());
    },
    scanTable(
      tableName: string,
      predicateOrOptions?: ((row: SqliteRow) => boolean) | SqliteScanOptions,
    ): SqliteRow[] {
      const options: SqliteScanOptions | undefined =
        typeof predicateOrOptions === "function"
          ? { predicate: predicateOrOptions }
          : predicateOrOptions;
      const predicate = options?.predicate;
      const limit = options?.limit;
      const requestedColumns = options?.columns;

      return readStable(() => {
        if (limit !== undefined && (limit <= 0 || Number.isNaN(limit))) {
          return [];
        }
        try {
          const table = getCatalog().tablesByName.get(tableName);
          if (!table || table.rootPgno <= 0) return [];
          const meta = getTableMeta(table);
          const projection = buildProjection(meta, requestedColumns);
          const rows: SqliteRow[] = [];

          const acceptRow = (row: SqliteRow): boolean => {
            if (!predicate || predicate(row)) {
              rows.push(row);
              if (limit !== undefined && rows.length >= limit) {
                return false;
              }
            }
            return true;
          };

          if (projection) {
            visitTableBtreeProjected(
              src,
              table.rootPgno,
              header.textEncoding,
              header,
              projection,
              acceptRow,
              meta.isWithoutRowid,
            );
          } else {
            visitTableBtree(
              src,
              table.rootPgno,
              header.textEncoding,
              header,
              ({ rowid, values }) =>
                acceptRow(
                  materializeFullRow(meta, rowid, values, requestedColumns),
                ),
              meta.isWithoutRowid,
            );
          }
          return rows;
        } catch (error) {
          wrapTableError(tableName, error);
        }
      });
    },
    seekRowid(
      tableName: string,
      rowid: number,
      columns?: readonly string[],
    ): SqliteRow | undefined {
      return readStable(() => {
        if (!Number.isSafeInteger(rowid)) return undefined;
        try {
          const table = getCatalog().tablesByName.get(tableName);
          if (!table || table.rootPgno <= 0) return undefined;
          const meta = getTableMeta(table);
          if (meta.isWithoutRowid) return undefined;
          const projection = buildProjection(meta, columns);
          const td = new TextDecoder(
            decodeTextDecoderEncoding(header.textEncoding),
          );
          const found = seekTableBtreeRowid(
            src,
            table.rootPgno,
            rowid,
            header,
            td,
            projection ?? undefined,
          );
          if (!found) return undefined;
          if (found.row) return found.row;
          return materializeFullRow(
            meta,
            found.rowid,
            found.values ?? [],
            columns,
          );
        } catch (error) {
          wrapTableError(tableName, error);
        }
      });
    },
    scanIndexPrefix(
      tableName: string,
      indexedColumns: readonly string[],
      keyPrefix: readonly (string | number | null)[],
      columns?: readonly string[],
    ): SqliteRow[] | null {
      return readStable(() => {
        if (header.textEncoding !== 1) return null;
        if (
          indexedColumns.length === 0 ||
          keyPrefix.length === 0 ||
          keyPrefix.length > indexedColumns.length
        ) {
          return null;
        }
        const encodedPrefix = encodeIndexPrefix(keyPrefix);
        if (!encodedPrefix) return null;

        try {
          const table = getCatalog().tablesByName.get(tableName);
          if (!table || table.rootPgno <= 0) return null;
          const meta = getTableMeta(table);
          if (meta.isWithoutRowid) return null;

          const indexMeta = findMatchingIndex(
            meta,
            indexedColumns,
            encodedPrefix.length,
          );
          if (!indexMeta) return null;

          const rawRowids = collectIndexPrefixRowids(
            src,
            indexMeta.rootPgno,
            header,
            indexMeta.columns,
            encodedPrefix,
          );
          if (rawRowids.length === 0) return [];

          rawRowids.sort(compareRowidKeys);
          const projection = buildProjection(meta, columns);
          const td = new TextDecoder(
            decodeTextDecoderEncoding(header.textEncoding),
          );
          const rows: SqliteRow[] = [];
          let prevRowid: number | bigint | undefined;
          for (const rid of rawRowids) {
            if (prevRowid !== undefined && compareRowidKeys(rid, prevRowid) === 0) {
              continue;
            }
            prevRowid = rid;
            const found = seekTableBtreeRowid(
              src,
              table.rootPgno,
              rid,
              header,
              td,
              projection ?? undefined,
            );
            if (!found) continue;
            rows.push(
              found.row ??
                materializeFullRow(
                  meta,
                  found.rowid,
                  found.values ?? [],
                  columns,
                ),
            );
          }
          return rows;
        } catch (error) {
          wrapTableError(tableName, error);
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
