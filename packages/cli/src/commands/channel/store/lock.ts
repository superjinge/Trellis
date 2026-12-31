export {
  acquireLock,
  releaseLock,
  withLock,
  tryAcquireLockSync,
  stealStaleLockSync,
  pidAlive,
  parseLockPid,
  type AcquireLockOptions,
  type TryAcquireLockResult,
} from "@mindfoldhq/trellis-core/channel";
