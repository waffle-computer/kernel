/** Results as programs expect them. The kernel's core uses these too. */
import { BLOCK, type Calls, type FdStat, type Stat } from "./calls.ts"
import { type Access, EBADF, type LentView, writeTimes, writeU64 } from "./wire.ts"

/** After so many bytes a call asks whether the turn is over. */
export const MOST_AT_ONCE = 1 << 20

/** A Preview 1 result: zero or a positive errno. `BLOCK` stays what it is. */
export function resultOf(result: number): number {
  if (result >= 0) return 0
  return result === BLOCK ? BLOCK : -result
}

/** Whether the first `count` pieces have no bytes at all. */
export function areEmpty(pieces: Uint32Array, count: number): boolean {
  for (let i = 0; i < count; i++) if (pieces[i * 2 + 1] !== 0) return false
  return true
}
/** Why the program may not read `fd`, or not write to it, or 0. `stat` says afterwards what it is. */
export function accessErrno<P>(
  calls: Calls<P>,
  proc: P,
  fd: number,
  access: Access,
  stat: FdStat,
): number {
  // The kernel takes the negative number of the current folder for a descriptor.
  if (fd < 0 || calls.fdstat(proc, fd, stat) < 0) return EBADF
  return (stat.access & access) === 0 ? EBADF : 0
}

export const FILESTAT_BYTES = 64
/** With what Preview 1 leaves out. */
export const FILESTAT_EXT_BYTES = 96
enum StatExt {
  MODE = 1,
  OWNER = 2,
  BLOCKS = 4,
  FIFO = 8,
  RDEV = 16,
}
export function writeStat(view: LentView, ptr: number, stat: Stat, extended: boolean): 0 {
  writeU64(view, ptr, stat.dev)
  writeU64(view, ptr + 8, stat.ino)
  writeU64(view, ptr + 16, stat.type)
  writeU64(view, ptr + 24, stat.nlink)
  writeU64(view, ptr + 32, stat.size)
  writeTimes(view, ptr + 40, stat.times)
  if (!extended) return 0
  const fifo = stat.fifo ? StatExt.FIFO : 0
  view.setUint32(
    ptr + 64,
    StatExt.MODE | StatExt.OWNER | StatExt.BLOCKS | fifo | (stat.rdev ? StatExt.RDEV : 0),
    true,
  )
  view.setUint32(ptr + 68, stat.mode, true)
  view.setUint32(ptr + 72, stat.uid, true)
  view.setUint32(ptr + 76, stat.gid, true)
  writeU64(view, ptr + 80, stat.blocks)
  writeU64(view, ptr + 88, stat.rdev)
  return 0
}
