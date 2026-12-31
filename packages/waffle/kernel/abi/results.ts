/** Results as programs expect them, for the calls that are answered outside of the core. */
import type { Stat } from "./calls.ts"
import { type LentView, writeTimes, writeU64 } from "./wire.ts"

/** After so many bytes a call asks whether the turn is over. */
export const MOST_AT_ONCE = 1 << 20

/** With what Preview 1 leaves out, a `filestat` has 96 bytes instead of 64. */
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
