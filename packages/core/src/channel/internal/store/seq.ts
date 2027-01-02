import fs from "node:fs";
import path from "node:path";

const READ_TAIL_BYTES = 4096;
const TAIL_SCAN_CHUNK = 64 * 1024;
const EMPTY_BUF = Buffer.alloc(0);
let sidecarTmpCounter = 0;

/** Parse the sidecar file content. Returns null on missing / non-integer. */
function parseSidecar(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Reject leading +/-/0x/whitespace permutations; require pure digits.
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

function readSidecarSync(sidecarPath: string): number | null {
  try {
    return parseSidecar(fs.readFileSync(sidecarPath, "utf-8"));
  } catch {
    return null;
  }
}

export function readAtSync(fd: number, position: number, length: number): Buffer {
  if (length <= 0) return EMPTY_BUF;
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n === 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

export function isAsciiWhitespace(byte: number): boolean {
  return (
    byte === 0x20 ||
    byte === 0x09 ||
    byte === 0x0d ||
    byte === 0x0a ||
    byte === 0x0b ||
    byte === 0x0c
  );
}

function trimAsciiWhitespace(
  buf: Buffer,
  start: number,
  end: number,
): { start: number; end: number } | null {
  let s = start;
  let e = end;
  while (s < e && isAsciiWhitespace(buf[s])) s += 1;
  while (e > s && isAsciiWhitespace(buf[e - 1])) e -= 1;
  return s < e ? { start: s, end: e } : null;
}

function scanBufferLastSeq(buf: Buffer): {
  seq: number | null;
  sawNonWhitespace: boolean;
} {
  let sawNonWhitespace = false;
  let end = buf.length;
  while (end > 0) {
    const nl = buf.lastIndexOf(0x0a, end - 1);
    const lineStart = nl >= 0 ? nl + 1 : 0;
    const trimmed = trimAsciiWhitespace(buf, lineStart, end);
    if (trimmed !== null) {
      sawNonWhitespace = true;
      try {
        const parsed = JSON.parse(
          buf.toString("utf-8", trimmed.start, trimmed.end),
        ) as { seq?: number };
        if (typeof parsed.seq === "number" && Number.isFinite(parsed.seq)) {
          return { seq: parsed.seq, sawNonWhitespace: true };
        }
      } catch {
        // Skip corrupt line and continue backward.
      }
    }
    end = nl;
  }
  return { seq: null, sawNonWhitespace };
}

function scanBackwardForSeqFd(
  fd: number,
  startOffset: number,
  initialCarry: Buffer,
  initialSawNonWhitespace: boolean,
  jsonlPath: string,
): number {
  let carry = initialCarry;
  let sawNonWhitespace = initialSawNonWhitespace;
  let offset = startOffset;

  while (offset > 0) {
    const start = Math.max(0, offset - TAIL_SCAN_CHUNK);
    const chunk = readAtSync(fd, start, offset - start);
    if (chunk.length === 0) break;

    let complete: Buffer;
    if (start > 0) {
      const firstNl = chunk.indexOf(0x0a);
      if (firstNl < 0) {
        carry = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
        offset = start;
        continue;
      }
      complete =
        carry.length > 0
          ? Buffer.concat([chunk.subarray(firstNl + 1), carry])
          : chunk.subarray(firstNl + 1);
      carry = chunk.subarray(0, firstNl);
    } else {
      complete = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      carry = EMPTY_BUF;
    }

    const res = scanBufferLastSeq(complete);
    if (res.seq !== null) return res.seq;
    if (res.sawNonWhitespace) sawNonWhitespace = true;
    offset = start;
  }

  if (carry.length > 0) {
    const res = scanBufferLastSeq(carry);
    if (res.seq !== null) return res.seq;
    if (res.sawNonWhitespace) sawNonWhitespace = true;
  }

  if (sawNonWhitespace) {
    throw new Error(`Unable to recover channel seq from ${jsonlPath}`);
  }
  return 0;
}

function truncateBackwardFromOffsetFd(fd: number, startOffset: number): number {
  let offset = startOffset;
  while (offset > 0) {
    const start = Math.max(0, offset - TAIL_SCAN_CHUNK);
    const chunk = readAtSync(fd, start, offset - start);
    const newline = chunk.lastIndexOf(0x0a);
    if (newline >= 0) {
      const newSize = start + newline + 1;
      fs.ftruncateSync(fd, newSize);
      return newSize;
    }
    offset = start;
  }
  fs.ftruncateSync(fd, 0);
  return 0;
}

/**
 * Truncate an incomplete trailing record on an already-open FD.
 * Returns the resulting file size (unchanged if already newline-terminated).
 *
 * Caller must hold the channel lock.
 */
export function truncateIncompleteTailFd(fd: number, size: number): number {
  if (size === 0) return 0;
  const lastByte = readAtSync(fd, size - 1, 1);
  if (lastByte.length === 0) return 0;
  if (lastByte[0] === 0x0a) return size;
  return truncateBackwardFromOffsetFd(fd, size);
}

/**
 * Read the last valid numeric seq on an already-open FD by scanning
 * backward in bounded chunks without loading the whole file.
 */
export function readLastJsonlSeqFd(
  fd: number,
  size: number,
  jsonlPath: string,
): number {
  if (size === 0) return 0;
  const tailLen = Math.min(size, READ_TAIL_BYTES);
  const tailStart = size - tailLen;
  const tailBuf = readAtSync(fd, tailStart, tailLen);
  if (tailBuf.length === 0) return 0;

  let usable = tailBuf;
  let carry: Buffer = EMPTY_BUF;
  if (tailStart > 0) {
    const firstNl = tailBuf.indexOf(0x0a);
    if (firstNl < 0) {
      return scanBackwardForSeqFd(fd, tailStart, tailBuf, false, jsonlPath);
    }
    usable = tailBuf.subarray(firstNl + 1);
    carry = tailBuf.subarray(0, firstNl);
  }

  const res = scanBufferLastSeq(usable);
  if (res.seq !== null) return res.seq;
  if (tailStart === 0) {
    if (res.sawNonWhitespace) {
      throw new Error(`Unable to recover channel seq from ${jsonlPath}`);
    }
    return 0;
  }
  return scanBackwardForSeqFd(
    fd,
    tailStart,
    carry,
    res.sawNonWhitespace,
    jsonlPath,
  );
}

/**
 * Fused single-pread torn-tail truncation + tail seq recovery on one FD.
 * Fast path (newline-terminated tail with valid last record) performs
 * exactly one `pread` syscall.
 *
 * Caller must hold the channel lock.
 */
export function truncateAndReadLastSeqFd(
  fd: number,
  size: number,
  jsonlPath: string,
): { size: number; lastSeq: number } {
  if (size === 0) return { size: 0, lastSeq: 0 };

  const tailLen = Math.min(size, READ_TAIL_BYTES);
  const tailStart = size - tailLen;
  const tailBuf = readAtSync(fd, tailStart, tailLen);
  if (tailBuf.length === 0) return { size: 0, lastSeq: 0 };

  let completeTail: Buffer;
  let newSize: number;
  if (tailBuf[tailBuf.length - 1] === 0x0a) {
    completeTail = tailBuf;
    newSize = tailStart + tailBuf.length;
  } else {
    const lastNl = tailBuf.lastIndexOf(0x0a);
    if (lastNl >= 0) {
      newSize = tailStart + lastNl + 1;
      fs.ftruncateSync(fd, newSize);
      completeTail = tailBuf.subarray(0, lastNl + 1);
    } else {
      newSize = truncateBackwardFromOffsetFd(fd, tailStart);
      if (newSize === 0) return { size: 0, lastSeq: 0 };
      return { size: newSize, lastSeq: readLastJsonlSeqFd(fd, newSize, jsonlPath) };
    }
  }

  let usable = completeTail;
  let carry: Buffer = EMPTY_BUF;
  if (tailStart > 0) {
    const firstNl = completeTail.indexOf(0x0a);
    if (firstNl < 0) {
      return {
        size: newSize,
        lastSeq: scanBackwardForSeqFd(
          fd,
          tailStart,
          completeTail,
          false,
          jsonlPath,
        ),
      };
    }
    usable = completeTail.subarray(firstNl + 1);
    carry = completeTail.subarray(0, firstNl);
  }

  const res = scanBufferLastSeq(usable);
  if (res.seq !== null) return { size: newSize, lastSeq: res.seq };
  if (tailStart === 0) {
    if (res.sawNonWhitespace) {
      throw new Error(`Unable to recover channel seq from ${jsonlPath}`);
    }
    return { size: newSize, lastSeq: 0 };
  }
  return {
    size: newSize,
    lastSeq: scanBackwardForSeqFd(
      fd,
      tailStart,
      carry,
      res.sawNonWhitespace,
      jsonlPath,
    ),
  };
}

/**
 * If `events.jsonl` ends mid-record (no trailing newline — ENOSPC or
 * SIGKILL during append), truncate to the last complete line. A complete
 * JSONL record is written as stringify(event) plus a trailing newline, so
 * a missing final newline is the torn-tail signal. Complete but
 * unparseable lines are left intact — that is mid-file damage, not a
 * torn tail.
 *
 * Caller must hold the channel lock.
 */
export async function truncateIncompleteTail(jsonlPath: string): Promise<void> {
  let fd: number;
  try {
    fd = fs.openSync(jsonlPath, "r+");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    truncateIncompleteTailFd(fd, stat.size);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Compute the next seq to assign by reconciling the `.seq` sidecar with
 * the JSONL tail. Repairs the sidecar when it is missing, corrupted,
 * lower than the JSONL tail, or ahead of the JSONL tail (for example,
 * after manual corruption or a stale future reservation).
 *
 * Caller must hold the channel lock when invoking this and the
 * subsequent JSONL append + sidecar write.
 */
export async function reconcileSeq(
  jsonlPath: string,
  sidecarPath: string,
): Promise<number> {
  const sidecar = readSidecarSync(sidecarPath);
  let jsonlTail = 0;
  let fd: number | null = null;
  try {
    fd = fs.openSync(jsonlPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (fd !== null) {
    try {
      const stat = fs.fstatSync(fd);
      jsonlTail = readLastJsonlSeqFd(fd, stat.size, jsonlPath);
    } finally {
      fs.closeSync(fd);
    }
  }

  // Decision matrix:
  //   sidecar = N, jsonl = N      -> normal; next = N+1
  //   sidecar = N, jsonl = N+k    -> sidecar stale; repair forward to N+k
  //   sidecar = N, jsonl = N-k    -> sidecar ahead of JSONL;
  //                                   rewind to JSONL tail so we never
  //                                   leave a seq gap from a stale
  //                                   reservation
  //   sidecar = null, jsonl = M   -> lazy rebuild; use jsonl tail
  const last = jsonlTail;
  if (sidecar !== last) {
    writeSidecarSync(sidecarPath, last);
  }
  return last;
}

export function writeSidecarSync(sidecarPath: string, seq: number): void {
  const buf = Buffer.from(`${seq}\n`, "utf-8");
  let fd: number;
  try {
    // Overwrite in place when `.seq` already exists: avoids APFS rename
    // metadata journal cost (~4.4x faster) and keeps `events.jsonl` as the
    // authoritative source repaired by `reconcileSeq`.
    fd = fs.openSync(sidecarPath, "r+");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const tmp = `${sidecarPath}.tmp.${process.pid}.${++sidecarTmpCounter}`;
    try {
      try {
        fs.writeFileSync(tmp, buf);
      } catch (writeErr) {
        if ((writeErr as NodeJS.ErrnoException).code === "ENOENT") {
          fs.mkdirSync(path.dirname(sidecarPath), { recursive: true });
          fs.writeFileSync(tmp, buf);
        } else {
          throw writeErr;
        }
      }
      fs.renameSync(tmp, sidecarPath);
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best-effort temp cleanup
      }
      throw err;
    }
    return;
  }

  try {
    const prevSize = fs.fstatSync(fd).size;
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset, offset);
    }
    if (prevSize > buf.length) {
      fs.ftruncateSync(fd, buf.length);
    }
  } finally {
    fs.closeSync(fd);
  }
}

export async function writeSidecar(
  sidecarPath: string,
  seq: number,
): Promise<void> {
  writeSidecarSync(sidecarPath, seq);
}
