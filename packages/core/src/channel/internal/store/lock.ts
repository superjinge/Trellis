/**
 * File-based advisory lock primitive.
 *
 * Publishes lockfiles atomically via a unique sibling temp file + hard
 * link (`linkSync`) so competing processes never observe a 0-byte window
 * and cannot steal a live lock during acquisition. Each lockfile stores
 * `${pid}:${nonce}` for forensic inspection, token-checked release, and
 * stale-lock recovery.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_RETRY_INTERVAL_MS = 25;
const DEFAULT_MAX_WAIT_MS = 5000;
const LINK_FALLBACK_CODES: ReadonlySet<string> = new Set([
  "ENOSYS",
  "ENOTSUP",
  "EXDEV",
]);

export interface AcquireLockOptions {
  retryIntervalMs?: number;
  maxWaitMs?: number;
  mode?: number;
}

export type TryAcquireLockResult =
  | { acquired: true; token: string }
  | { acquired: false; holderPid: number | null; raw: string | null };

export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function parseLockPid(raw: string): number | null {
  const m = /^(\d+)(?::|$)/.exec(raw.trim());
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function readLockHolder(lockFile: string): {
  acquired: false;
  holderPid: number | null;
  raw: string | null;
} {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(lockFile, "utf-8").trim();
  } catch {
    raw = null;
  }
  const holderPid = raw === null ? null : parseLockPid(raw);
  return { acquired: false, holderPid, raw };
}

function writeTokenExclusive(filePath: string, token: string, mode: number): void {
  const fd = fs.openSync(filePath, "wx", mode);
  try {
    fs.writeSync(fd, token);
  } finally {
    fs.closeSync(fd);
  }
}

export function tryAcquireLockSync(
  lockFile: string,
  opts?: { mode?: number },
): TryAcquireLockResult {
  const dir = path.dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true });
  const mode = opts?.mode ?? 0o644;
  const nonce = crypto.randomBytes(6).toString("hex");
  const token = `${process.pid}:${nonce}`;
  const tmp = path.join(
    dir,
    `.${path.basename(lockFile)}.${process.pid}.${nonce}.tmp`,
  );

  try {
    writeTokenExclusive(tmp, token, mode);
    try {
      fs.linkSync(tmp, lockFile);
      return { acquired: true, token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        return readLockHolder(lockFile);
      }
      if (code !== undefined && LINK_FALLBACK_CODES.has(code)) {
        try {
          writeTokenExclusive(lockFile, token, mode);
          return { acquired: true, token };
        } catch (fallbackErr) {
          if ((fallbackErr as NodeJS.ErrnoException).code === "EEXIST") {
            return readLockHolder(lockFile);
          }
          throw fallbackErr;
        }
      }
      throw err;
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // already removed or never created
    }
  }
}

export function stealStaleLockSync(
  lockFile: string,
  opts?: { logPrefix?: string },
): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(lockFile, "utf-8").trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  const holderPid = parseLockPid(raw);
  if (holderPid !== null && pidAlive(holderPid)) {
    return false;
  }

  // Serialize stale-lock stealing via a sibling mutex so two contenders that
  // observed the same dead PID cannot unlink a fresh live lock installed by
  // the winner.
  const stealLock = `${lockFile}.steal`;
  let steal = tryAcquireLockSync(stealLock);
  if (!steal.acquired) {
    if (steal.holderPid !== null && !pidAlive(steal.holderPid)) {
      try {
        fs.unlinkSync(stealLock);
      } catch {
        return false;
      }
      steal = tryAcquireLockSync(stealLock);
    }
    if (!steal.acquired) {
      return false;
    }
  }

  try {
    let recheckedRaw: string;
    try {
      recheckedRaw = fs.readFileSync(lockFile, "utf-8").trim();
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
    const recheckedPid = parseLockPid(recheckedRaw);
    if (recheckedPid !== null && pidAlive(recheckedPid)) {
      return false;
    }
    try {
      fs.unlinkSync(lockFile);
    } catch {
      return false;
    }
    if (opts?.logPrefix !== "") {
      process.stderr.write(
        `${opts?.logPrefix ?? "[channel lock]"} stale lock from dead pid ${recheckedPid ?? 0} stolen at ${lockFile}\n`,
      );
    }
    return true;
  } finally {
    releaseLock(stealLock, steal.token);
  }
}

export async function acquireLock(
  lockFile: string,
  opts: AcquireLockOptions = {},
): Promise<string> {
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  const interval = opts.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const deadline = Date.now() + maxWaitMs;

  while (true) {
    const res = tryAcquireLockSync(lockFile, {
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    });
    if (res.acquired) return res.token;

    if (stealStaleLockSync(lockFile)) continue;

    if (Date.now() >= deadline) {
      throw new Error(
        `Failed to acquire lock ${lockFile} within ${maxWaitMs}ms`,
      );
    }
    await sleep(interval);
  }
}

export function releaseLock(lockFile: string, expectedToken?: string): void {
  try {
    const content = fs.readFileSync(lockFile, "utf-8").trim();
    const matches =
      expectedToken !== undefined
        ? content === expectedToken
        : parseLockPid(content) === process.pid;
    if (matches) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // already gone
  }
}

export async function withLock<T>(
  lockFile: string,
  fn: () => Promise<T> | T,
  opts?: AcquireLockOptions,
): Promise<T> {
  const token = await acquireLock(lockFile, opts);
  try {
    return await fn();
  } finally {
    releaseLock(lockFile, token);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
