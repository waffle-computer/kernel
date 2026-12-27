import { FileType, ROOT_INO } from "../../../../packages/waffle/kernel/core-ts/files/src/store.ts"
import {
  DentryField as D,
  DentryFlag,
  DIRECT_PAGES,
  END,
  fileAt,
  FIRST_VOLUME,
  isStaying,
  HandleField as H,
  Head,
  INLINE_NAME_WORDS,
  InodeField as I,
  type Layout,
  MAX_VOLUMES,
  MountField,
  MountState,
  NAME_LENGTH,
  OVERFLOW_WORDS,
  OverflowField,
  PAGE,
  PAGE_WORDS,
  PageField as P,
  PageState,
} from "../../../../packages/waffle/kernel/core-ts/files/src/shared/layout.ts"
import { memoryFileNames } from "./memory-file-names.ts"
import type { SharedDisk } from "./disk.ts"
import {
  hasOwnRoom,
  mountRow,
  volumeIn,
  volumesOf,
} from "../../../../packages/waffle/kernel/core-ts/files/src/shared/mounts.ts"
import { slotOf } from "../../../../packages/waffle/kernel/core-ts/files/src/shared/page-cache.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS } from "./space.ts"

/** What is looked at. */
interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: Layout
  /** The words of the store in it. */
  readonly w: Int32Array
}
interface Locked extends Tables {
  /** Needed where other Workers may change them meanwhile. */
  readonly lock?: { take(): void; drop(): void }
}
/** Every broken rule in the shared state. Holds the lock, so other Workers may go on running. */
export function check(tables: Locked): string[] {
  tables.lock?.take()
  const bad = inspect(tables)
  tables.lock?.drop()
  return bad
}
function inspect(store: Tables): string[] {
  const { w, at } = store
  const f = new Float64Array(store.memory, at.base * 4)
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < 20 && bad.push(text))
  if (w[Head.UNDO] !== 0) say(`undo log has ${w[Head.UNDO]} entries`)
  if ((w[Head.NAMES]! & 1) !== 0) say("names are open")
  if ((w[Head.MOVED]! & 1) !== 0) say("names that move are open")

  const chain = (
    what: string,
    head: number,
    table: number,
    words: number,
    link: number,
    limit: number,
  ): Set<number> => {
    const seen = new Set<number>()
    for (let i = w[head]!; i !== 0 && i !== END; i = w[table + i * words + link]!) {
      if (seen.has(i) || i < 0 || i >= limit) {
        say(`${what} list broken at ${i}`)
        break
      }
      seen.add(i)
    }
    return seen
  }
  const freeInodes = chain("free inode", Head.INODE_FREE, at.inode, I.WORDS, I.DIRTY, at.inodes)
  const freeDentries = chain(
    "free dentry",
    Head.DENTRY_FREE,
    at.dentry,
    D.WORDS,
    D.NEXT,
    at.dentries,
  )
  const freePages = chain("free page", Head.PAGE_FREE, at.pageTable, P.WORDS, P.NEXT, at.pages)
  const freeHandles = chain("free handle", Head.HANDLE_FREE, at.handle, H.WORDS, H.NEXT, at.handles)
  const dying = chain("dying file", Head.DYING, at.inode, I.WORDS, I.NEXT_DYING, at.inodes)
  const dirtyInodes = chain("dirty inode", Head.DIRTY_INODES, at.inode, I.WORDS, I.DIRTY, at.inodes)
  const dirtyDentries = chain(
    "dirty dentry",
    Head.DIRTY_DENTRIES,
    at.dentry,
    D.WORDS,
    D.DIRTY,
    at.dentries,
  )
  const dirtyPages = chain("dirty page", Head.DIRTY_PAGES, at.pageTable, P.WORDS, P.NEXT, at.pages)

  const links = new Map<number, number>()
  const children = new Map<number, number>()
  const opens = new Map<number, number>()
  const inBuckets = new Set<number>()
  for (let b = 0; b <= at.bucketMask; b++) {
    for (let d = w[at.buckets + b]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!) {
      if (inBuckets.has(d)) {
        say(`dentry ${d} twice in buckets`)
        break
      }
      inBuckets.add(d)
    }
  }
  const slots = new Set<number>()
  /** Directories whose names are only on disk. */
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
  const reached = new Set<number>([ROOT_INO].concat(hidden))
  const queue = [ROOT_INO].concat(hidden)
  while (queue.length > 0) {
    const dir = queue.pop()!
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
      if (w[e + D.COOKIE]! <= cookie) say(`dentry ${d} cookie order`)
      cookie = w[e + D.COOKIE]!
      previous = d
      slots.add(d)
      const length = w[e + D.LENGTH]! & 0xffff
      if (length > INLINE_NAME_WORDS * 4)
        for (let s = w[e + D.NAME]!; s !== 0; s = w[at.dentry + s * D.WORDS + OverflowField.NEXT]!)
          slots.add(s)
      const child = w[e + D.CHILD]!
      links.set(child, (links.get(child) ?? 0) + 1)
      const mode = w[at.inode + child * I.WORDS + I.MODE]!
      if (mode === 0) say(`dentry ${d} of ${dir} names free inode ${child}`)
      if (mode >>> 16 !== FileType.DIR) {
        reached.add(child)
        continue
      }
      if (reached.has(child)) say(`directory ${child} has two names`)
      if (w[at.inode + child * I.WORDS + I.PARENT] !== dir) say(`directory ${child} parent link`)
      children.set(dir, (children.get(dir) ?? 0) + 1)
      reached.add(child)
      queue.push(child)
    }
    if (w[r + I.ABSENT] !== 0) {
      absent++
      // When the disk is gone, some names may have been about to leave, and nobody brings back the others.
      const most = w[Head.DISK_GONE] === 0 ? 0 : w[r + I.COUNT]!
      if (count > most || w[r + I.COUNT] === 0)
        say(`directory ${dir} is absent, counts ${w[r + I.COUNT]}, has ${count}`)
      continue
    }
    if (count !== w[r + I.COUNT]) say(`directory ${dir} counts ${w[r + I.COUNT]}, has ${count}`)
    if (previous !== w[r + I.LAST]) say(`directory ${dir} last`)
  }
  if (
    inBuckets.size !==
    [...inBuckets].filter((d) => w[at.dentry + d * D.WORDS + D.PARENT] !== 0).length
  )
    say("free dentry in a bucket")
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
    const gone =
      (w[at.dentry + d * D.WORDS + D.LENGTH]! & DentryFlag.GONE) !== 0 && dirtyDentries.has(d)
    if (gone) {
      const length = w[at.dentry + d * D.WORDS + D.LENGTH]! & 0xffff
      slots.add(d)
      if (length > INLINE_NAME_WORDS * 4)
        for (
          let s = w[at.dentry + d * D.WORDS + D.NAME]!;
          s !== 0;
          s = w[at.dentry + s * D.WORDS + OverflowField.NEXT]!
        )
          slots.add(s)
    }
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
    const source = type === FileType.FILE ? w[r + I.AUX]! : 0
    if (source !== 0) slots.add(source)
    if (source !== 0 && w[at.dentry + source * D.WORDS + OverflowField.NEXT] !== 0)
      say(`file ${ino} has more than one slot for its source`)
    if (type !== FileType.LINK) continue
    let room = 0
    for (
      let s = w[r + I.DIRECT]!;
      s !== 0;
      s = w[at.dentry + s * D.WORDS + OverflowField.NEXT]!, room += OVERFLOW_WORDS * 4
    )
      slots.add(s)
    if (Math.ceil(f[(r + I.SIZE) >> 1]! / (OVERFLOW_WORDS * 4)) * OVERFLOW_WORDS * 4 !== room)
      say(`link ${ino} has room for ${room} bytes`)
  }
  const memoryNames = memoryFileNames(store, slots, say)
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++)
    if (slots.has(d) === freeDentries.has(d))
      say(`dentry slot ${d} ${freeDentries.has(d) ? "used and free" : "lost"}`)

  for (let h = 1; h < w[Head.HANDLE_HIGH]!; h++) {
    const ino = w[at.handle + h * H.WORDS]!
    if ((ino === 0) !== freeHandles.has(h))
      say(`handle ${h} ${ino === 0 ? "lost" : "used and free"}`)
    if (ino !== 0) opens.set(ino, (opens.get(ino) ?? 0) + 1)
  }
  // What is mounted counts as open.
  for (const volume of volumesOf(w))
    if (w[mountRow(volume) + MountField.STATE] === MountState.MOUNTED)
      opens.set(
        w[mountRow(volume) + MountField.ROOT]!,
        (opens.get(w[mountRow(volume) + MountField.ROOT]!) ?? 0) + 1,
      )
  const pagesSeen = new Map<number, number>()
  const used = new Map<number, number>()
  let maps = 0
  const own = (page: number, ino: number): void => {
    // Of a volume in memory, those that the disk Worker keeps count too.
    if (page !== 0) used.set(volumeIn(w, at, ino), (used.get(volumeIn(w, at, ino)) ?? 0) + 1)
    if (page <= 0) return
    if (pagesSeen.has(page)) say(`page ${page} in ${pagesSeen.get(page)} and ${ino}`)
    pagesSeen.set(page, ino)
    if (freePages.has(page)) say(`page ${page} of ${ino} is free`)
    if ((w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0)
      say(`page ${page} of ${ino} is dropped`)
  }
  /** Volumes in memory number their files together, and apart from the saved one. */
  const numbers = {
    saved: { next: w[Head.NEXT_FILE]!, files: new Set<number>() },
    memory: { next: w[Head.NEXT_MEMORY_FILE]! + 1, files: new Set<number>() },
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    if ((w[r + I.SEQ]! & 1) !== 0) say(`inode ${ino} is open`)
    if (w[r + I.MODE] === 0) {
      if (!freeInodes.has(ino) && !dirtyInodes.has(ino)) say(`inode ${ino} lost`)
      continue
    }
    if (freeInodes.has(ino)) say(`inode ${ino} used and free`)
    const file = fileAt(w, at, ino)
    const { next, files } = volumeIn(w, at, ino) === FIRST_VOLUME ? numbers.saved : numbers.memory
    if (file === 0 || file >= next || files.has(file))
      say(`inode ${ino} is file ${file}, the next one is ${next}`)
    files.add(file)
    if ((opens.get(ino) ?? 0) !== w[r + I.OPENS])
      say(`inode ${ino} has ${opens.get(ino) ?? 0} handles, counts ${w[r + I.OPENS]}`)
    const isDirectory = w[r + I.MODE]! >>> 16 === FileType.DIR
    const named = links.get(ino) ?? 0
    if (!isDirectory && w[r + I.NAMED] !== named)
      say(`inode ${ino} counts ${w[r + I.NAMED]} names in memory, has ${named}`)
    const isPartly = isDirectory ? w[r + I.ABSENT] !== 0 : absent > 0
    const wanted = !isDirectory ? named : reached.has(ino) ? 2 + (children.get(ino) ?? 0) : 0
    if (isPartly ? w[r + I.NLINK]! < wanted : w[r + I.NLINK] !== wanted)
      say(`inode ${ino} nlink ${w[r + I.NLINK]}, want ${wanted}`)
    // Its names are in directories that are only on disk. The next commit sees it, and then it goes. Without the disk it stays.
    const isKnown = w[r + I.DIRTY] !== 0 || w[Head.DISK_GONE] !== 0
    const isLoose = isPartly && !isDirectory && w[r + I.NLINK]! > 0 && isKnown
    if (
      !isLoose &&
      !isStaying(w, at, ino) &&
      !reached.has(ino) &&
      w[r + I.OPENS] === 0 &&
      !dying.has(ino)
    )
      say(`inode ${ino} has no name and no handle`)
    if (isDirectory || w[r + I.MODE]! >>> 16 === FileType.LINK) continue
    const pages = Math.ceil(f[(r + I.SIZE) >> 1]! / PAGE)
    for (let i = 0; i < DIRECT_PAGES; i++) {
      if (i >= pages && w[r + I.DIRECT + i] !== 0) say(`inode ${ino} has page ${i} past its end`)
      own(w[r + I.DIRECT + i]!, ino)
    }
    const map = (page: number, use: (entry: number) => void): void => {
      own(page, ino)
      if (page > 0 && volumeIn(w, at, ino) !== FIRST_VOLUME) maps++
      if (page > 0) for (let i = 0; i < PAGE_WORDS; i++) use(w[at.page + page * PAGE_WORDS + i]!)
    }
    map(w[r + I.INDIRECT]!, (page) => own(page, ino))
    map(w[r + I.DOUBLE]!, (middle) => map(middle, (page) => own(page, ino)))
  }
  const { inodes, slots: slotsUsed } = countOfMemory(store, memoryNames)
  if (w[Head.MEMORY_INODES] !== inodes)
    say(`${w[Head.MEMORY_INODES]} inodes of files in memory counted, there are ${inodes}`)
  if (w[Head.MEMORY_SLOTS] !== slotsUsed)
    say(`${w[Head.MEMORY_SLOTS]} slots of files in memory counted, there are ${slotsUsed}`)
  if (w[mountRow(FIRST_VOLUME) + MountField.MAPS] !== maps)
    say(
      `${w[mountRow(FIRST_VOLUME) + MountField.MAPS]} maps of files in memory counted, there are ${maps}`,
    )
  // The first row counts the pages of all others, except of those that have their own room.
  // The anonymous tmpfs has no mount row and contributes only to the common budget.
  const common = volumesOf(w).filter((volume) => !hasOwnRoom(w, volume)).concat(MAX_VOLUMES)
  used.set(
    FIRST_VOLUME,
    common.reduce((sum, volume) => sum + (used.get(volume) ?? 0), 0),
  )
  for (const volume of volumesOf(w).concat(FIRST_VOLUME)) {
    const counted = w[mountRow(volume) + MountField.PAGES]!
    if (counted !== (used.get(volume) ?? 0))
      say(`volume ${volume} counts ${counted} pages, has ${used.get(volume) ?? 0}`)
  }
  for (const ino of dirtyInodes)
    if (volumeIn(w, at, ino) !== FIRST_VOLUME)
      say(`inode ${ino} of volume ${volumeIn(w, at, ino)} waits for the disk`)
  const held = heldPages(w, at, say)
  let waiting = 0
  for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) {
    const isMarked =
      !freePages.has(page) && (w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.HELD) !== 0
    if (isMarked !== held.has(page))
      say(
        `page ${page} is ${isMarked ? "marked, and nobody has taken it" : "taken, and not marked"}`,
      )
    if (held.has(page) && (pagesSeen.has(page) || freePages.has(page)))
      say(`page ${page} is taken for a write and ${freePages.has(page) ? "free" : "in a file"}`)
    const dropped =
      (w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0 &&
      !freePages.has(page)
    if (dropped) waiting++
    if (!pagesSeen.has(page) && !freePages.has(page) && !dropped && !held.has(page))
      say(`page ${page} lost`)
  }
  let again = 0
  for (
    let page = w[Head.PAGE_AGAIN]!;
    page !== 0 && again <= at.pages;
    page = w[at.pageTable + page * P.WORDS + P.AGAIN]!, again++
  ) {
    if (
      w[at.pageTable + page * P.WORDS + P.STATE] !== (PageState.DIRTY | PageState.DROPPED) ||
      !dirtyPages.has(page)
    )
      say(`page ${page} is not one to take again`)
  }
  const unused = Array.from(dirtyPages).filter(
    (page) => (w[at.pageTable + page * P.WORDS + P.STATE]! & PageState.DROPPED) !== 0,
  ).length
  if (again !== unused) say(`${again} pages to take again, want ${unused}`)
  const left = at.pages - 1 - pagesSeen.size - waiting - held.size
  if (w[Head.PAGES_LEFT] !== left) say(`${w[Head.PAGES_LEFT]} pages left, want ${left}`)
  if (w[Head.DIRTY_PAGE_COUNT] !== dirtyPages.size)
    say(`${w[Head.DIRTY_PAGE_COUNT]} dirty pages, list has ${dirtyPages.size}`)
  return bad
}

/** The pages that Workers have taken for long writes. Each may be in one list, once. */
function heldPages(w: Int32Array, at: Layout, say: (what: string) => void): ReadonlySet<number> {
  const held = new Set<number>()
  for (let first: number = Head.HELD; first < Head.LOADS; first++)
    for (let page = w[first]!; page !== 0; page = w[at.pageTable + page * P.WORDS + P.AGAIN]!) {
      if (held.has(page)) {
        say(`page ${page} is taken twice`)
        break
      }
      held.add(page)
    }
  return held
}

/** The inodes of all volumes in memory, and the slots that their names, links and sources take. */
function countOfMemory({ w, at }: Tables, memoryNames: number): { inodes: number; slots: number } {
  const isInMemory = (ino: number): boolean => volumeIn(w, at, ino) !== FIRST_VOLUME
  const chainFrom = (first: number): number => {
    let count = 0
    for (let slot = first; slot !== 0; slot = w[at.dentry + slot * D.WORDS + OverflowField.NEXT]!)
      count++
    return count
  }
  let inodes = 0
  let slots = memoryNames
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
    if (type === 0 || !isInMemory(ino)) continue
    inodes++
    if (type === FileType.LINK) slots += chainFrom(w[r + I.DIRECT]!)
    if (type === FileType.FILE) slots += chainFrom(w[r + I.AUX]!)
    if (type !== FileType.DIR) continue
    for (let d = w[r + I.FIRST]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.NEXT]!) {
      const e = at.dentry + d * D.WORDS
      const isLong = (w[e + D.LENGTH]! & NAME_LENGTH) > INLINE_NAME_WORDS * 4
      slots += 1 + (isLong ? chainFrom(w[e + D.NAME]!) : 0)
    }
  }
  return { inodes, slots }
}

/**
 * Every broken rule between memory, the disk Worker's own tables and the space it calls free. Only between commits.
 * `others` counts blocks that a test has taken for itself.
 */
export function checkDisk(store: Tables, disk: SharedDisk, others = 0): string[] {
  const { w, at } = store
  const bad: string[] = []
  const say = (text: string): void => void (bad.length < 20 && bad.push(text))
  const owners = new Map<number, string>()
  const own = (block: number, what: string): void => {
    if (owners.has(block)) say(`block ${block} is ${what} and ${owners.get(block)}`)
    owners.set(block, what)
  }
  const rows = new Map<number, number>()
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++)
    if (w[at.inode + row * I.WORDS + I.MODE] !== 0 && volumeIn(w, at, row) === FIRST_VOLUME)
      rows.set(fileAt(w, at, row), row)
  disk.index.eachBlock((file, index, block) => {
    own(block, `page ${index} of ${file}`)
    const ino = rows.get(file)
    if (ino === undefined) return
    const r = at.inode + ino * I.WORDS
    const slot = slotOf(w, at, r, index)
    if (slot > 0 && w[slot]! < 0 && w[slot] !== -block)
      say(`page ${index} of ${ino} is at ${-w[slot]!}, saved at ${block}`)
  })
  for (const block of disk.ownBlocks()) own(block, "names or metadata")
  if (disk.space.contents !== owners.size + ROOT_BLOCKS + others)
    say(`${disk.space.contents} blocks in use, want ${owners.size + ROOT_BLOCKS + others}`)
  const logs = disk.ownSegments()
  for (const block of owners.keys())
    if (logs.has(Math.floor(block / SEGMENT_BLOCKS))) say(`block ${block} lies in a log`)
  if (disk.space.logs !== logs.size) say(`${disk.space.logs} segments with logs, want ${logs.size}`)
  for (const problem of disk.index.problems()) say(problem)
  return bad.concat(checkPlaces(store, disk))
}

/** Every page of a file in memory that is not in the cache has a place of its own in the disk Worker, and no place is forgotten. */
function checkPlaces(store: Tables, { memory: { places } }: SharedDisk): string[] {
  const { w, at } = store
  const bad: string[] = []
  let named = 0
  const look = (place: number, row: number, index: number): void => {
    if (place >= 0) return
    named++
    if (places.rowOf(-place) !== row || places.indexOf(-place) !== index)
      bad.push(`page ${index} of ${row} is not at place ${-place}`)
  }
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const r = at.inode + row * I.WORDS
    if (w[r + I.MODE]! >>> 16 !== FileType.FILE || volumeIn(w, at, row) === FIRST_VOLUME) continue
    const last = Math.ceil(new Float64Array(store.memory, at.base * 4)[(r + I.SIZE) >> 1]! / PAGE)
    for (let index = 0; index < last; index++) {
      const slot = slotOf(w, at, r, index)
      if (slot > 0) look(w[slot]!, row, index)
    }
  }
  if (named + w[Head.PLACES_LOST]! < places.used)
    bad.push(`${places.used} places in use, ${named} named and ${w[Head.PLACES_LOST]} lost`)
  return bad.slice(0, 20)
}
