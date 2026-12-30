/** Which volume an inode is in, and what a mounted one hides. */
import {
  FIRST_VOLUME,
  Head,
  InodeField as I,
  type Layout,
  MAX_VOLUMES,
  MEMORY_SHARE,
  MountField,
  MountState,
} from "./store.ts"

/** The first word of a volume's row. */
export const mountRow = (volume: number): number => Head.MOUNTS + volume * MountField.WORDS
/** Whether its pages count only for itself, and not for what all files in memory may have together. */
export const hasOwnRoom = (w: Int32Array, volume: number): boolean =>
  w[mountRow(volume) + MountField.OWN_ROOM] !== 0
export const volumeIn = (w: Int32Array, at: Layout, ino: number): number =>
  w[at.inode + ino * I.WORDS + I.VOLUME]!

/** What all volumes in memory together count of a table whose rows nobody can take from them. */
export type MemoryCount = Head.MEMORY_INODES | Head.MEMORY_SLOTS
/** How many of them there may be beside a saved volume, which keeps the rest for itself. */
export const mostInMemory = (at: Layout, count: MemoryCount): number =>
  Math.floor((count === Head.MEMORY_INODES ? at.inodes : at.dentries) * MEMORY_SHARE)

/** The volumes that somebody uses, beside the first. */
export function volumesOf(w: Int32Array): number[] {
  const all = Array.from({ length: MAX_VOLUMES }, (_, volume) => volume)
  return all.filter(
    (volume) =>
      volume !== FIRST_VOLUME && w[mountRow(volume) + MountField.STATE] !== MountState.FREE,
  )
}
/** What a name of the first volume leads to on the disk: a directory that something is mounted on, and not what is mounted. */
export function savedChild(w: Int32Array, at: Layout, child: number): number {
  const volume = volumeIn(w, at, child)
  return volume === FIRST_VOLUME ? child : w[mountRow(volume) + MountField.COVERED]!
}

export interface MountOptions {
  /** Pages of 4 KiB that it may fill. Usually as many as all volumes in memory may have together. */
  readonly pages?: number
  /** Its pages don't count for what all of them may have. Only for the system's own files, see `SYSTEM_PAGES`. */
  readonly hasOwnRoom?: boolean
  readonly mode?: number
  /** Names in it are computed: `/proc`. */
  readonly computed?: boolean
  /** Files in it are not in the store: a path that leads there gets the answer `OUTSIDE`. */
  readonly outside?: boolean
}
