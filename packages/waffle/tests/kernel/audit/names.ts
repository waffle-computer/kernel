import {
  Absent,
  Head,
  InodeField as I,
  DentryField as D,
  DentryFlag,
  NAME_LENGTH,
  INLINE_NAME_WORDS,
  OVERFLOW_WORDS,
  OverflowField,
  MountField,
  MountState,
  FIRST_VOLUME,
  LONGEST_NAME,
  type Layout,
} from "../../../kernel/tables/store.ts"
import { FileType, ROOT_INO } from "../../../kernel/tables/files.ts"
import { volumeIn, volumesOf, mountRow } from "../../../kernel/tables/mounts.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { hashOf, bucketOf } from "../../../kernel/tables/name-hash.ts"
import type { Say, Tables } from "./tables.ts"
import { memoryFileNames } from "./memory-file-names.ts"
import type { Lists } from "./lists.ts"

function bucketsOf(store: Tables, say: Say) {
  const { w, at } = store
  const inBuckets = new Set<number>()
  const hash = hasherOf(store)
  const visit = (b: number): void => {
    for (let d = w[at.buckets + b]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!) {
      if (inBuckets.has(d)) {
        say(`dentry ${d} twice in buckets`)
        break
      }
      inBuckets.add(d)
      const row = at.dentry + d * D.WORDS
      const noted = w[row + D.HASH]!
      const parent = w[row + D.PARENT]!
      if (noted !== hash(d)) say(`dentry ${d} has the hash of another name`)
      if (bucketOf(at, noted, parent) !== at.buckets + b) say(`dentry ${d} is in bucket ${b}`)
    }
  }
  for (let b = 0; b <= at.bucketMask; b++) visit(b)
  return inBuckets
}

export function namesOf(store: Tables, lists: Lists, say: Say) {
  const { w, at } = store
  const { dying, freeDentries, dirtyDentries } = lists
  const links = new Map<number, number>()
  const children = new Map<number, number>()
  const inBuckets = bucketsOf(store, say)
  const slots = new Set<number>()
  const addName = (dentry: number): void => {
    const row = at.dentry + dentry * D.WORDS
    const rest = restOfName(store, row)
    const length = w[row + D.LENGTH]! & NAME_LENGTH
    const wanted = length > INLINE_NAME_WORDS * 4 ? Math.ceil(length / (OVERFLOW_WORDS * 4)) : 0
    if (rest.size !== wanted)
      say(`dentry ${dentry} has ${rest.size} slots for ${length} bytes of name`)
    slots.add(dentry)
    for (const slot of rest) slots.add(slot)
  }
  /** Directories with names that are only on disk. */
  let absent = 0
  // No name leads to a directory while something is mounted on it, or to a volume that is being emptied.
  const hidden = volumesOf(w).flatMap((volume) => {
    const row = mountRow(volume)
    const isEnding = w[row + MountField.STATE] === MountState.ENDING
    const ino = w[row + (isEnding ? MountField.ROOT : MountField.COVERED)]!
    // Of one that is being emptied the root is freed last. Its row can have another file by then. Before that it has no name.
    const isThere =
      w[at.inode + ino * I.WORDS + I.MODE] !== 0 &&
      volumeIn(w, at, ino) === volume &&
      !dying.has(ino)
    return isEnding && !isThere ? [] : [ino]
  })
  /** The names that are in a directory. */
  const listed = new Set<number>()
  const queue = [ROOT_INO].concat(hidden)
  const reached = new Set<number>(queue)
  const follow = (dir: number, d: number, e: number): void => {
    const child = w[e + D.CHILD]!
    links.set(child, (links.get(child) ?? 0) + 1)
    const mode = w[at.inode + child * I.WORDS + I.MODE]!
    if (mode === 0) say(`dentry ${d} of ${dir} names free inode ${child}`)
    if (mode >>> TYPE_SHIFT !== FileType.DIR) {
      reached.add(child)
      return
    }
    if (reached.has(child)) {
      say(`directory ${child} has two names`)
      return
    }
    if (w[at.inode + child * I.WORDS + I.PARENT] !== dir) say(`directory ${child} parent link`)
    children.set(dir, (children.get(dir) ?? 0) + 1)
    reached.add(child)
    queue.push(child)
  }
  const visit = (dir: number): void => {
    const r = at.inode + dir * I.WORDS
    let previous = 0
    let cookie = 0
    let count = 0
    for (let d = w[r + I.FIRST]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.NEXT]!) {
      const e = at.dentry + d * D.WORDS
      if (++count > at.dentries) {
        say(`directory ${dir} has a loop`)
        break
      }
      if (!inBuckets.has(d)) say(`dentry ${d} of ${dir} is in no bucket`)
      if (freeDentries.has(d) || (w[e + D.LENGTH]! & DentryFlag.GONE) !== 0)
        say(`dentry ${d} of ${dir} is free or gone`)
      if (w[e + D.PARENT] !== dir) say(`dentry ${d} has parent ${w[e + D.PARENT]}, is in ${dir}`)
      if (w[e + D.PREVIOUS] !== previous) say(`dentry ${d} back link`)
      // Saved names come back singly in lookup order. Changed names still follow one another by cookie.
      if (w[r + I.ABSENT] !== Absent.SOME || dirtyDentries.has(d)) {
        if (w[e + D.COOKIE]! <= cookie) say(`dentry ${d} cookie order`)
        cookie = w[e + D.COOKIE]!
      }
      previous = d
      addName(d)
      listed.add(d)
      if ((w[e + D.DIRTY] !== 0) !== dirtyDentries.has(d))
        say(`dentry ${d} says wrongly whether the disk has it`)
      follow(dir, d, e)
    }
    if (w[r + I.ABSENT] !== Absent.NONE) absent++
    if (w[r + I.ABSENT] === Absent.ALL) {
      // When the disk is gone, some names may have been about to leave, and nobody brings back the others.
      const most = w[Head.DISK_GONE] === 0 ? 0 : w[r + I.COUNT]!
      if (count > most || w[r + I.COUNT] === 0)
        say(`directory ${dir} is absent, counts ${w[r + I.COUNT]}, has ${count}`)
      return
    }
    if (w[r + I.ABSENT] === Absent.SOME) count += w[r + I.AWAY_COUNT]!
    if (count !== w[r + I.COUNT]) say(`directory ${dir} counts ${w[r + I.COUNT]}, has ${count}`)
    if (previous !== w[r + I.LAST]) say(`directory ${dir} last`)
  }
  while (queue.length) visit(queue.pop()!)
  for (const d of inBuckets)
    if (!listed.has(d)) say(`dentry ${d} is in a bucket and in no directory`)
  const memoryNames = checkSlots(store, lists, slots, addName, say)
  return { links, children, absent, reached, slots, memoryNames }
}
export type Tree = ReturnType<typeof namesOf>

function checkSlots(
  store: Tables,
  { dirtyDentries, freeDentries }: Lists,
  slots: Set<number>,
  addName: (dentry: number) => void,
  say: Say,
): number {
  const { w, at } = store
  const f = new Float64Array(store.memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
    const gone =
      (w[at.dentry + d * D.WORDS + D.LENGTH]! & DentryFlag.GONE) !== 0 && dirtyDentries.has(d)
    if (gone) addName(d)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> TYPE_SHIFT
    if (type === FileType.FILE) addSource(store, ino, slots, say)
    if (type !== FileType.LINK) continue
    const text = slotsFrom(store, w[r + I.DIRECT]!)
    const room = text.size * OVERFLOW_WORDS * 4
    for (const slot of text) slots.add(slot)
    if (Math.ceil(f[(r + I.SIZE) >> 1]! / (OVERFLOW_WORDS * 4)) * OVERFLOW_WORDS * 4 !== room)
      say(`link ${ino} has room for ${room} bytes`)
  }
  const count = memoryFileNames(store, slots, say)
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++)
    if (slots.has(d) === freeDentries.has(d))
      say(`dentry slot ${d} ${freeDentries.has(d) ? "used and free" : "lost"}`)
  return count
}

/**
 * What stands for the contents of a file is in one slot. There is a second one only while the file still has pages of the contents
 * before these: whoever took them away was cut off, and whoever needs its pages next goes on with that.
 */
function addSource(store: Tables, ino: number, slots: Set<number>, say: Say): void {
  const { w, at } = store
  const r = at.inode + ino * I.WORDS
  const all = sourceOf(store, ino)
  for (const slot of all) slots.add(slot)
  const hasPages = w.subarray(r + I.DIRECT, r + I.DOUBLE + 1).some((place) => place !== 0)
  if (all.size > (hasPages ? 2 : 1)) say(`file ${ino} has ${all.size} slots for its source`)
}
/** The slots of what stands for the contents of a file. */
function sourceOf(store: Pick<Tables, "w" | "at">, ino: number): ReadonlySet<number> {
  return slotsFrom(store, store.w[store.at.inode + ino * I.WORDS + I.AUX]!)
}
/** Whether a file can still have pages of the contents before these. They go by a size that it doesn't have any more. */
export function hasFormerPages(store: Pick<Tables, "w" | "at">, ino: number): boolean {
  const { w, at } = store
  const isFile = w[at.inode + ino * I.WORDS + I.MODE]! >>> TYPE_SHIFT === FileType.FILE
  return isFile && sourceOf(store, ino).size > 1
}
/** The slots from `first` on, one behind the other. It ends where a wrong list would go round or leave the table. */
function slotsFrom({ w, at }: Pick<Tables, "w" | "at">, first: number): ReadonlySet<number> {
  const slots = new Set<number>()
  let slot = first
  while (slot > 0 && slot < at.dentries && !slots.has(slot)) {
    slots.add(slot)
    slot = w[at.dentry + slot * D.WORDS + OverflowField.NEXT]!
  }
  return slots
}
/** What a name has beside its own slot. */
function restOfName(tables: Pick<Tables, "w" | "at">, row: number): ReadonlySet<number> {
  const { w } = tables
  const isLong = (w[row + D.LENGTH]! & NAME_LENGTH) > INLINE_NAME_WORDS * 4
  return slotsFrom(tables, isLong ? w[row + D.NAME]! : 0)
}
/** Copy one name without any bytes left over from an earlier occupant of its slots. */
function copyName({ w, at }: Tables, row: number, name: Int32Array): number {
  const length = Math.min(w[row + D.LENGTH]! & NAME_LENGTH, LONGEST_NAME)
  name.fill(0)
  if (length <= INLINE_NAME_WORDS * 4) name.set(w.subarray(row + D.NAME, row + D.WORDS))
  else copyOverflow(w, at, w[row + D.NAME]!, name)
  return length
}

/** The store represents a name as a string of single bytes, including any invalid text. */
export function nameReader(store: Tables): (row: number) => string {
  const name = new Int32Array(Math.ceil(LONGEST_NAME / Int32Array.BYTES_PER_ELEMENT))
  const bytes = new Uint8Array(name.buffer)
  return (row) => {
    const length = copyName(store, row, name)
    return String.fromCharCode(...bytes.subarray(0, length))
  }
}

function hasherOf(store: Tables): (dentry: number) => number {
  const name = new Int32Array(Math.ceil(LONGEST_NAME / Int32Array.BYTES_PER_ELEMENT))
  const bytes = new Uint8Array(name.buffer)
  return (dentry) => {
    const length = copyName(store, store.at.dentry + dentry * D.WORDS, name)
    bytes.fill(0, length)
    return hashOf(name, length)
  }
}
/** Puts what the slots from `first` on have one behind the other, as far as there is room. */
export function copyOverflow(w: Int32Array, at: Layout, first: number, into: Int32Array): void {
  let slot = first
  for (let done = 0; slot > 0 && done < into.length; done += OVERFLOW_WORDS) {
    const from = at.dentry + slot * D.WORDS + OverflowField.NAME
    into.set(w.subarray(from, from + Math.min(OVERFLOW_WORDS, into.length - done)), done)
    slot = w[at.dentry + slot * D.WORDS + OverflowField.NEXT]!
  }
}
/** The names in the directory with this row, each once, also when the list goes round. */
export function namesIn({ w, at }: Tables, row: number): ReadonlySet<number> {
  const names = new Set<number>()
  let name = w[row + I.FIRST]!
  while (name > 0 && name < at.dentries && !names.has(name)) {
    names.add(name)
    name = w[at.dentry + name * D.WORDS + D.NEXT]!
  }
  return names
}
/** The inodes of all volumes in memory, and the slots that their names, links and sources take. */
export function countOfMemory(store: Tables): { inodes: number; slots: number } {
  const { w, at } = store
  const isInMemory = (ino: number): boolean => volumeIn(w, at, ino) !== FIRST_VOLUME
  let inodes = 0
  let slots = 0
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> TYPE_SHIFT
    if (type === 0 || !isInMemory(ino)) continue
    inodes++
    if (type === FileType.LINK) slots += slotsFrom(store, w[r + I.DIRECT]!).size
    if (type === FileType.FILE) slots += slotsFrom(store, w[r + I.AUX]!).size
    if (type !== FileType.DIR) continue
    for (const name of namesIn(store, r))
      slots += 1 + restOfName(store, at.dentry + name * D.WORDS).size
  }
  return { inodes, slots }
}
