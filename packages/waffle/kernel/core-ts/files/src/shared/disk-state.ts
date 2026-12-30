import { Durable, FIRST_VOLUME, Head, InodeField as I, type Layout, ModeFlag, MountField } from "../../../../tables/store.ts"
import { hasOwnRoom, type MemoryCount, mostInMemory, mountRow } from "../../../../tables/mounts.ts"
import { RoomKind, type Room } from "../../../../tables/disk.ts"
/** The room that a volume has. What programs have changed and nobody has saved yet takes its room already. */
export function roomOf(w: Int32Array, at: Layout, volume: number, out: Room): void {
  out.files = out.freeFiles = 0
  if (volume !== FIRST_VOLUME) {
    const row = mountRow(volume)
    const isComputed = (w[at.inode + w[row + MountField.ROOT]! * I.WORDS + I.MODE]! & ModeFlag.NAMES_COMPUTED) !== 0
    out.kind = isComputed ? RoomKind.COMPUTED : RoomKind.MEMORY
    out.blocks = out.free = out.available = 0
    if (isComputed) return
    const own = w[row + MountField.LIMIT]! - w[row + MountField.PAGES]!
    const left = hasOwnRoom(w, volume) ? own : Math.min(own, leftInMemory(w))
    out.blocks = w[row + MountField.LIMIT]!
    out.free = out.available = Math.max(0, left)
    if (Atomics.load(w, Head.DURABLE) !== 0) countFiles(w, at, out)
    return
  }
  const durable = Atomics.load(w, Head.DURABLE)
  if (durable === Durable.NO) {
    out.kind = RoomKind.MEMORY
    out.blocks = at.pages
    out.free = out.available = Atomics.load(w, Head.PAGES_LEFT)
    return
  }
  out.kind = durable === Durable.DISK ? RoomKind.DISK : RoomKind.MEMORY
  out.blocks = Atomics.load(w, Head.DISK_BLOCKS)
  // The three are not written at once, so they may not fit each other for a moment.
  const free = Math.min(out.blocks, Atomics.load(w, Head.DISK_FREE)) - Atomics.load(w, Head.DIRTY_PAGE_COUNT)
  out.free = Math.max(0, durable === Durable.DISK ? free : Math.min(free, leftInMemory(w)))
  out.available = Math.min(out.free, Atomics.load(w, Head.DISK_AVAILABLE))
}


/**
 * How many pages all files in memory may still get together. Without a saved volume those of the first one are among them: what
 * its disk Worker had after the last commit, and what has changed since.
 */
export function leftInMemory(w: Int32Array): number {
  const row = mountRow(FIRST_VOLUME)
  const left = w[row + MountField.LIMIT]! - w[row + MountField.PAGES]!
  if (Atomics.load(w, Head.DURABLE) !== Durable.WORKER) return left
  const kept = Atomics.load(w, Head.DISK_BLOCKS) - Atomics.load(w, Head.DISK_FREE)
  return left - kept - Atomics.load(w, Head.DIRTY_PAGE_COUNT)
}


/** All volumes in memory together. A file needs an inode and at least one slot for its name. */
function countFiles(w: Int32Array, at: Layout, out: Room): void {
  const leftOf = (count: MemoryCount): number => mostInMemory(at, count) - Atomics.load(w, count)
  out.files = mostInMemory(at, Head.MEMORY_INODES)
  out.freeFiles = Math.max(0, Math.min(leftOf(Head.MEMORY_INODES), leftOf(Head.MEMORY_SLOTS)))
}
