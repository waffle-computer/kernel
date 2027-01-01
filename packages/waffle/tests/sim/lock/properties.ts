export const LockProperty = {
  /** One at a time has the lock, and nobody is there while somebody else changes something. */
  ALONE: "lock.alone",
  /** Every change is there as a whole, or not at all. */
  WHOLE: "lock.whole",
  /** Whoever sleeps for the lock is told when it is free. */
  WOKEN: "lock.woken",
  /** Nobody sleeps for longer than planned, in case whoever should wake it is gone. */
  LIMITED: "lock.limited",
  /** Nobody keeps the lock who was told to stop or whose call has broken down, and in the end nobody has it. */
  FREE: "lock.free",
  /** While nobody has the lock no change is half done, and no reader is kept waiting for one. */
  SETTLED: "lock.settled",
} as const
/** A rare state: somebody took the lock from one that was told to stop. */
export const FROM_STOPPED = "lock.taken-from-stopped"
