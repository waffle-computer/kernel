/**
 * An empty file system in new tables, and the top directory as a volume has it. Nobody else has seen the memory yet, so nothing here
 * takes the lock or notes what was there before.
 */
import {
  Absent,
  DiskState,
  type Durable,
  END,
  FIRST_COOKIE,
  FIRST_VOLUME,
  Head,
  InodeField,
  type Layout,
  MEMORY_SHARE,
  MountField,
  NO_CUT,
  ON_DISK,
} from "../tables/store.ts"
import { mountRow } from "../tables/mounts.ts"
import { Saved, TIME_WORDS, TYPE_SHIFT } from "../../store/log/records.ts"
import { FileType, ROOT_INO } from "../tables/files.ts"
import { fileNow } from "../../store/clock.ts"
import { nsOf, putNs } from "../../store/time.ts"

/** What everybody may do in the top directory of a new file system, which belongs to root. */
export const ROOT_MODE = 0o755
const TIMES = [InodeField.ATIME, InodeField.MTIME, InodeField.CTIME] as const
/** The three times lie one behind the other, in a row and in what a volume says of a file. */
const TIMES_WORDS = TIMES.length * TIME_WORDS

const rootAt = (at: Layout): number => at.inode + ROOT_INO * InodeField.WORDS
const wordsOf = (memory: SharedArrayBuffer, at: Layout): Int32Array =>
  new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)

/** Makes an empty file system. */
export function formatFiles(memory: SharedArrayBuffer, at: Layout, durable: Durable): void {
  const w = wordsOf(memory, at)
  w[Head.PAGE_AT] = at.page
  w[Head.PAGES] = at.pages
  w[Head.INODE_HIGH] = ROOT_INO + 1
  w[Head.NEXT_FILE] = ROOT_INO + 1
  // The number 0 says "none" in all of these.
  w[Head.DENTRY_HIGH] = w[Head.PAGE_HIGH] = w[Head.HANDLE_HIGH] = 1
  w[Head.PAGES_LEFT] = at.pages - 1
  w[Head.DIRTY_INODES] = w[Head.DIRTY_DENTRIES] = w[Head.DIRTY_PAGES] = END
  w[Head.DURABLE] = durable
  w[mountRow(FIRST_VOLUME) + MountField.LIMIT] = Math.floor(at.pages * MEMORY_SHARE)
  w[Head.DISK_IDLE] = DiskState.AWAKE
  const root = rootAt(at)
  w[root + InodeField.MODE] = (FileType.DIR << TYPE_SHIFT) | ROOT_MODE
  w[root + InodeField.NLINK] = 2
  w[root + InodeField.PARENT] = ROOT_INO
  w[root + InodeField.COOKIE] = FIRST_COOKIE
  w[root + InodeField.FILE] = ROOT_INO
  const now = nsOf(fileNow())
  for (const time of TIMES) putNs(w, root + time, now)
  putNs(w, Head.LATEST, now)
}

/** What a volume says of its top directory, see `Saved`, and when it was changed last. */
export interface SavedRoot {
  readonly inode: Int32Array
  readonly latest: Int32Array
}
/** Puts the top directory there as the volume has it. Its names come when somebody needs them. */
export function putRoot(w: Int32Array, at: Layout, { inode, latest }: SavedRoot): void {
  const root = rootAt(at)
  w[root + InodeField.MODE] = inode[Saved.MODE]!
  w[root + InodeField.NLINK] = inode[Saved.NLINK]!
  w[root + InodeField.UID] = inode[Saved.UID]!
  w[root + InodeField.GID] = inode[Saved.GID]!
  w.set(inode.subarray(Saved.ATIME, Saved.ATIME + TIMES_WORDS), root + InodeField.ATIME)
  w[root + InodeField.FILE] = ROOT_INO | ON_DISK
  w[root + InodeField.CUT] = NO_CUT
  w[root + InodeField.COOKIE] = inode[Saved.COOKIE]!
  w[root + InodeField.COUNT] = inode[Saved.COUNT]!
  w[root + InodeField.ABSENT] = inode[Saved.COUNT]! > 0 ? Absent.ALL : Absent.NONE
  w.set(latest, Head.LATEST)
}
