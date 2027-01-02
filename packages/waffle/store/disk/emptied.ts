/** Gives a folder of the top directory away at a mount, with all that is in it, and puts an empty one in its place. */
import { FileType, ROOT_INO } from "../../kernel/tables/files.ts"
import { FIRST_COOKIE, LAST_FILE, NO_CUT } from "../../kernel/tables/store.ts"
import { Record, Saved, SavedName, TIME_WORDS, TYPE_SHIFT, Words } from "../log/records.ts"
import { fileNow } from "../clock.ts"
import { nsAt, nsOf, putNs } from "../time.ts"
import { isMissing, Unreadable } from "./disk-file.ts"
import { type Index, readInode } from "./index.ts"
import { Item } from "./items.ts"

/** A folder that begins empty with each mount. It is in the top directory. */
export interface Emptied {
  readonly name: string
  readonly mode: number
  /** The user and the group that it belongs to. */
  readonly owner: number
}

/** What a start has changed for that. */
export interface Given {
  readonly records: Int32Array
  /** The device didn't give something just now. With that, the old contents could be freed, or the new folder made. */
  readonly isUnsure: boolean
}
export const NOTHING_GIVEN: Given = { records: new Int32Array(0), isUnsure: false }

const NAME_BYTES = (1 << TYPE_SHIFT) - 1

/**
 * One change: the name leads to a new folder, and the old one, or whatever has the name, has none any more. Its contents stay,
 * and `Sweep` frees them later. `index` has the change at once. The records go into the log with the first commit, so a mount that
 * never writes anything leaves the volume as it was, and the next one does the same again. Nothing changes when the folder is
 * empty already, or when there is none. Nor when no file number is left: nobody could make the folder again, and no system starts
 * without it. The old files stay then, and programs can remove them.
 */
export function giveAway(index: Index, { name, mode, owner }: Emptied): Given {
  const named = findName(index, name)
  if (!named) return NOTHING_GIVEN
  const device = new Asked()
  let old: Int32Array | undefined
  device.gives(() => (old = readInode(index.tree, named.file)))
  if (old && isAsNew(old, mode, owner)) return NOTHING_GIVEN
  if (index.nextFile > LAST_FILE) return { ...NOTHING_GIVEN, isUnsure: device.isUnsure }

  const out = new Words()
  const root = readInode(index.tree, ROOT_INO)!
  const time = nextTime(index)
  root.set(time, Saved.MTIME)
  root.set(time, Saved.CTIME)
  if (named.type === FileType.DIR) root[Saved.NLINK]!--
  const file = hasPlaceForNew(index, device) ? index.newFile() : undefined
  if (file !== undefined) {
    root[Saved.NLINK]!++
    putInode(out, file, emptyFolder(mode, owner, time))
    out.push(Record.ENTRY, ROOT_INO, named.cookie, SavedName.NAME + named.words.length)
    out.push(file, (FileType.DIR << TYPE_SHIFT) | named.length, ...named.words)
  } else {
    root[Saved.COUNT]!--
    out.push(Record.UNENTRY, ROOT_INO, named.cookie)
  }
  putInode(out, ROOT_INO, root)
  // When its inode can't be read, nothing can be written beside it either. Then its blocks are lost, and not the volume.
  if (old) putInode(out, named.file, withoutName(old))
  const records = out.taken()
  index.apply(records, { placed: () => {}, freed: () => {} })
  return { records, isUnsure: device.isUnsure }
}
/**
 * The newest files are at the end of the tree. With damage there, a volume can be read but takes no new file. Then the name only goes
 * away, and whoever needs the folder makes it.
 */
function hasPlaceForNew(index: Index, device: Asked): boolean {
  return device.gives(() => index.tree.find(index.nextFile, Item.INODE, 0))
}
/** In the top directory, or that one itself. */
export function emptyFolder(mode: number, owner: number, time: Int32Array): Int32Array {
  const inode = new Int32Array(Saved.WORDS)
  inode[Saved.MODE] = (FileType.DIR << TYPE_SHIFT) | mode
  inode[Saved.NLINK] = 2
  for (const at of [Saved.ATIME, Saved.MTIME, Saved.CTIME]) inode.set(time, at)
  inode[Saved.UID] = inode[Saved.GID] = owner
  inode[Saved.PARENT] = ROOT_INO
  inode[Saved.COOKIE] = FIRST_COOKIE
  return inode
}

/** The inode of a file that has one name less. Without any it is listed as one that nobody can reach. */
export function withoutName(inode: Int32Array): Int32Array {
  const left = inode.slice()
  if (inode[Saved.MODE]! >>> TYPE_SHIFT !== FileType.DIR) {
    left[Saved.NLINK]!--
    return left
  }
  left[Saved.NLINK] = 0
  left[Saved.PARENT] = 0
  return left
}
export function putInode(out: Words, file: number, inode: Int32Array): void {
  let count = inode.length
  while (inode[count - 1] === 0) count--
  out.push(Record.INODE, file, NO_CUT, count, ...inode.subarray(0, count))
}

/** What a start asks for here and can do without. */
class Asked {
  /** Something couldn't be read. It may be there a moment later, and what is damaged will not. */
  isUnsure = false
  /** Whether the disk gives what was written there. */
  gives(look: () => void): boolean {
    try {
      look()
      return true
    } catch (error) {
      if (!isMissing(error)) throw error
      this.isUnsure ||= error instanceof Unreadable
      return false
    }
  }
}
function isAsNew(inode: Int32Array, mode: number, owner: number): boolean {
  const isRight = inode[Saved.MODE] === ((FileType.DIR << TYPE_SHIFT) | mode)
  const isOwned = inode[Saved.UID] === owner && inode[Saved.GID] === owner
  return isRight && isOwned && inode[Saved.COUNT] === 0
}

interface Named {
  readonly file: number
  readonly type: number
  readonly cookie: number
  /** In bytes, and the bytes. */
  readonly length: number
  readonly words: Int32Array
}
/** A name in the top folder. Fails when the disk doesn't give the names before it. */
export function findName(index: Index, name: string): Named | undefined {
  const bytes = new TextEncoder().encode(name)
  const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4)
  padded.set(bytes)
  const wanted = new Int32Array(padded.buffer)
  let found: Named | undefined
  index.tree.scanFile(ROOT_INO, Item.NAME, 0, (_, kind, cookie, words, at) => {
    if (kind !== Item.NAME) return false
    const type = words[at + SavedName.LENGTH]! >>> TYPE_SHIFT
    const length = words[at + SavedName.LENGTH]! & NAME_BYTES
    const isIt =
      length === bytes.length && wanted.every((word, i) => word === words[at + SavedName.NAME + i])
    if (isIt) found = { file: words[at + SavedName.CHILD]!, type, cookie, length, words: wanted }
    return !isIt
  })
  return found
}

/** Later than every change in the volume, as the store gives its times. */
function nextTime({ latest }: Index): Int32Array {
  const [now, next] = [nsOf(fileNow()), nsAt(latest, 0) + 1n]
  const time = new Int32Array(TIME_WORDS)
  putNs(time, 0, now > next ? now : next)
  return time
}
