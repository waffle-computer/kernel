import { FileType, SOURCE_WORDS } from "../../../../tables/files.ts"
import { DentryField as D, fileAt, HAS_SOURCE, INLINE_NAME_WORDS, InodeField as I, type Layout, ModeFlag, NAME_LENGTH, NO_CUT, ON_DISK, OVERFLOW_WORDS, OverflowField as O } from "../../../../tables/store.ts"
import { savedChild } from "../../../../tables/mounts.ts"
import { Record, Saved, SavedName, TYPE_SHIFT, INODE_HEAD, ENTRY_HEAD, TEXT_HEAD, Words, TIME_WORDS } from "../../../../../store/log/records.ts"
const HIGH = 2 ** 32

/** All three, which stand in the same order in memory. */
const TIMES_WORDS = 3 * TIME_WORDS


const inode = new Int32Array(Saved.WORDS)

const isDirectoryMode = (mode: number): boolean => mode >>> TYPE_SHIFT === FileType.DIR


/** Take an inode from its table. `f` is the same memory as doubles. */
export function putInode(out: Words, w: Int32Array, f: Float64Array, at: Layout, ino: number, cut: number): void {
  const r = at.inode + ino * I.WORDS
  const size = f[(r + I.SIZE) >> 1]!
  inode.fill(0)
  const mode = w[r + I.MODE]!
  inode[Saved.MODE] = mode >>> TYPE_SHIFT === FileType.FILE ? mode & ~ModeFlag.MEMORY_OBJECT : mode
  inode[Saved.NLINK] = w[r + I.NLINK]!
  inode[Saved.SIZE] = size | 0
  for (let i = 0; i < TIMES_WORDS; i++) inode[Saved.ATIME + i] = w[r + I.ATIME + i]!
  inode[Saved.UID] = w[r + I.UID]!
  inode[Saved.GID] = w[r + I.GID]!
  if (isDirectoryMode(w[r + I.MODE]!)) putDirectory(w, at, r)
  else putFile(w, r, size)
  let count: number = Saved.WORDS
  while (inode[count - 1] === 0) count--
  const to = out.room(INODE_HEAD + count)
  out.words.set([Record.INODE, fileAt(w, at, ino), cut, count], to)
  out.words.set(inode.subarray(0, count), to + INODE_HEAD)
}

function putDirectory(w: Int32Array, at: Layout, r: number): void {
  // One that was removed is in none any more.
  inode[Saved.PARENT] = w[r + I.NLINK] === 0 ? 0 : fileAt(w, at, w[r + I.PARENT]!)
  inode[Saved.COOKIE] = w[r + I.COOKIE]!
  inode[Saved.COUNT] = w[r + I.COUNT]!
}

function putFile(w: Int32Array, r: number, size: number): void {
  inode[Saved.SIZE_HIGH] = Math.floor(size / HIGH)
  const aux = w[r + I.AUX]!
  inode[Saved.AUX] = aux !== 0 && w[r + I.MODE]! >>> TYPE_SHIFT === FileType.FILE ? HAS_SOURCE : aux
  const isSame = w[r + I.CONTENTS] === w[r + I.MTIME] && w[r + I.CONTENTS + 1] === w[r + I.MTIME + 1]
  if (!isSame) for (let i = 0; i < TIME_WORDS; i++) inode[Saved.CONTENTS + i] = w[r + I.CONTENTS + i]!
}


/**
 * The way back: a row at `r` of `m`, which `f` shows as doubles, for a file whose inode the tree has. What depends on
 * other rows is still missing: where a directory is, and how many names of a file are in memory. `AUX` of a file is as on
 * disk, until its text has a slot.
 */
export function takeInode(words: Int32Array, from: number, length: number, m: Int32Array, f: Float64Array, r: number, file: number): void {
  inode.fill(0)
  for (let i = 0; i < length; i++) inode[i] = words[from + i]!
  m[r + I.MODE] = inode[Saved.MODE]!
  m[r + I.UID] = inode[Saved.UID]!
  m[r + I.GID] = inode[Saved.GID]!
  m[r + I.NLINK] = inode[Saved.NLINK]!
  for (let i = 0; i < TIMES_WORDS; i++) m[r + I.ATIME + i] = inode[Saved.ATIME + i]!
  m[r + I.FILE] = file | ON_DISK
  m[r + I.CUT] = NO_CUT
  const isDirectory = isDirectoryMode(inode[Saved.MODE]!)
  f[(r + I.SIZE) >> 1] = (isDirectory ? 0 : inode[Saved.SIZE_HIGH]!) * HIGH + (inode[Saved.SIZE]! >>> 0)
  if (isDirectory) {
    m[r + I.COOKIE] = inode[Saved.COOKIE]!
    m[r + I.COUNT] = inode[Saved.COUNT]!
    m[r + I.ABSENT] = inode[Saved.COUNT]! > 0 ? 1 : 0
    return
  }
  m[r + I.AUX] = inode[Saved.AUX]!
  const source = isContentsLeftOut() ? Saved.MTIME : Saved.CONTENTS
  for (let i = 0; i < TIME_WORDS; i++) m[r + I.CONTENTS + i] = inode[source + i]!
}

const isContentsLeftOut = (): boolean => inode[Saved.CONTENTS] === 0 && inode[Saved.CONTENTS + 1] === 0


export function putEntry(out: Words, w: Int32Array, at: Layout, d: number): void {
  const r = at.dentry + d * D.WORDS
  const length = w[r + D.LENGTH]! & NAME_LENGTH
  const count = (length + 3) >> 2
  const child = savedChild(w, at, w[r + D.CHILD]!)
  const type = w[at.inode + child * I.WORDS + I.MODE]! >>> 16
  const to = out.room(ENTRY_HEAD + SavedName.NAME + count)
  const m = out.words
  m.set([Record.ENTRY, fileAt(w, at, w[r + D.PARENT]!), w[r + D.COOKIE]!, SavedName.NAME + count, fileAt(w, at, child), (type << TYPE_SHIFT) | length], to)
  const name = to + ENTRY_HEAD + SavedName.NAME
  if (count <= INLINE_NAME_WORDS) {
    for (let i = 0; i < count; i++) m[name + i] = w[r + D.NAME + i]!
    return
  }
  copySlots(w, at, w[r + D.NAME]!, m, name, count)
}


/** What a link says. */
export function putText(out: Words, w: Int32Array, f: Float64Array, at: Layout, ino: number): void {
  const r = at.inode + ino * I.WORDS
  const count = Math.ceil(f[(r + I.SIZE) >> 1]! / 4)
  const to = out.room(TEXT_HEAD + count)
  out.words.set([Record.TEXT, fileAt(w, at, ino), count], to)
  copySlots(w, at, w[r + I.DIRECT]!, out.words, to + TEXT_HEAD, count)
}

/** What the contents of a file are that are not in the volume. */
export function putSource(out: Words, w: Int32Array, at: Layout, ino: number): void {
  const to = out.room(TEXT_HEAD + SOURCE_WORDS)
  out.words.set([Record.TEXT, fileAt(w, at, ino), SOURCE_WORDS], to)
  copySlots(w, at, w[at.inode + ino * I.WORDS + I.AUX]!, out.words, to + TEXT_HEAD, SOURCE_WORDS)
}

function copySlots(w: Int32Array, at: Layout, first: number, out: Int32Array, to: number, count: number): void {
  let slot = first
  for (let done = 0; done < count; done += OVERFLOW_WORDS) {
    const from = at.dentry + slot * D.WORDS + O.NAME
    out.set(w.subarray(from, from + Math.min(OVERFLOW_WORDS, count - done)), to + done)
    slot = w[at.dentry + slot * D.WORDS + O.NEXT]!
  }
}
