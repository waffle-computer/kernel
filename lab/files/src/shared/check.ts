import { DISK_OWNER } from "../../../../packages/waffle/kernel/core-ts/combined/kernel/layout.ts"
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
  LONGEST_NAME,
  MapPage,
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
import type { SharedDisk } from "./disk.ts"
import {
  hasOwnRoom,
  mountRow,
  volumeIn,
  volumesOf,
} from "../../../../packages/waffle/kernel/core-ts/files/src/shared/mounts.ts"
import {
  bucketOf,
  hashOf,
} from "../../../../packages/waffle/kernel/core-ts/files/src/shared/name-hash.ts"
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

  /** Rows of the lists for the disk end with `END`, because 0 says there that a row is on none. */
  const chain = (
    what: string,
    head: number,
    table: number,
    words: number,
    link: number,
    limit: number,
    end = 0,
  ): Set<number> => {
    const seen = new Set<number>()
    for (let i = w[head]!; i !== end; i = w[table + i * words + link]!) {
      if (seen.has(i) || !(i > 0 && i < limit)) {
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
  const dirtyInodes = chain(
    "dirty inode",
    Head.DIRTY_INODES,
    at.inode,
    I.WORDS,
    I.DIRTY,
    at.inodes,
    END,
  )
  const dirtyDentries = chain(
    "dirty dentry",
    Head.DIRTY_DENTRIES,
    at.dentry,
    D.WORDS,
    D.DIRTY,
    at.dentries,
    END,
  )
  const dirtyPages = chain(
    "dirty page",
    Head.DIRTY_PAGES,
    at.pageTable,
    P.WORDS,
    P.NEXT,
    at.pages,
    END,
  )

  const links = new Map<number, number>()
  const children = new Map<number, number>()
  const opens = new Map<number, number>()
  const inBuckets = new Set<number>()
  const hash = hasherOf(store)
  for (let b = 0; b <= at.bucketMask; b++) {
    for (let d = w[at.buckets + b]!; d !== 0; d = w[at.dentry + d * D.WORDS + D.BUCKET_NEXT]!) {
      if (inBuckets.has(d)) {
        say(`dentry ${d} twice in buckets`)
        break
      }
      inBuckets.add(d)
      const [noted, parent] = [D.HASH, D.PARENT].map((field) => w[at.dentry + d * D.WORDS + field]!)
      if (noted !== hash(d)) say(`dentry ${d} has the hash of another name`)
      if (bucketOf(at, noted!, parent!) !== at.buckets + b) say(`dentry ${d} is in bucket ${b}`)
    }
  }
  const slots = new Set<number>()
  const addAll = (more: Iterable<number>): void => {
    for (const slot of more) slots.add(slot)
  }
  const addName = (dentry: number): void => {
    const row = at.dentry + dentry * D.WORDS
    const rest = restOfName(store, row)
    const length = w[row + D.LENGTH]! & NAME_LENGTH
    const wanted = length > INLINE_NAME_WORDS * 4 ? Math.ceil(length / (OVERFLOW_WORDS * 4)) : 0
    if (rest.size !== wanted)
      say(`dentry ${dentry} has ${rest.size} slots for ${length} bytes of name`)
    slots.add(dentry)
    addAll(rest)
  }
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
  /** The names that are in a directory. */
  const listed = new Set<number>()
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
      addName(d)
      listed.add(d)
      if ((w[e + D.DIRTY] !== 0) !== dirtyDentries.has(d))
        say(`dentry ${d} says wrongly whether the disk has it`)
      const child = w[e + D.CHILD]!
      links.set(child, (links.get(child) ?? 0) + 1)
      const mode = w[at.inode + child * I.WORDS + I.MODE]!
      if (mode === 0) say(`dentry ${d} of ${dir} names free inode ${child}`)
      if (mode >>> 16 !== FileType.DIR) {
        reached.add(child)
        continue
      }
      if (reached.has(child)) {
        // It may be the one that leads here.
        say(`directory ${child} has two names`)
        continue
      }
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
  for (const d of inBuckets)
    if (!listed.has(d)) say(`dentry ${d} is in a bucket and in no directory`)
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
    const gone =
      (w[at.dentry + d * D.WORDS + D.LENGTH]! & DentryFlag.GONE) !== 0 && dirtyDentries.has(d)
    if (gone) addName(d)
  }
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
    const source = type === FileType.FILE ? w[r + I.AUX]! : 0
    if (source !== 0) slots.add(source)
    if (source !== 0 && w[at.dentry + source * D.WORDS + OverflowField.NEXT] !== 0)
      say(`file ${ino} has more than one slot for its source`)
    if (type !== FileType.LINK) continue
    const text = slotsFrom(store, w[r + I.DIRECT]!)
    const room = text.size * OVERFLOW_WORDS * 4
    addAll(text)
    if (Math.ceil(f[(r + I.SIZE) >> 1]! / (OVERFLOW_WORDS * 4)) * OVERFLOW_WORDS * 4 !== room)
      say(`link ${ino} has room for ${room} bytes`)
  }
  for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++)
    if (slots.has(d) === freeDentries.has(d))
      say(`dentry slot ${d} ${freeDentries.has(d) ? "used and free" : "lost"}`)
  /** From there on the next ones are taken when none is on the list of the free ones. */
  const inUse = (what: string, head: number, rows: Iterable<number>): void => {
    for (const row of rows) if (row >= w[head]!) say(`${what} ${row} is in use, and above all`)
  }
  inUse("dentry slot", Head.DENTRY_HIGH, slots)
  inUse("inode", Head.INODE_HIGH, reached)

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
  const own = (page: number, ino: number, index: number): void => {
    // Of a volume in memory, those that the disk Worker keeps count too.
    if (page !== 0) used.set(volumeIn(w, at, ino), (used.get(volumeIn(w, at, ino)) ?? 0) + 1)
    if (page <= 0) return
    if (pagesSeen.has(page)) say(`page ${page} in ${pagesSeen.get(page)} and ${ino}`)
    pagesSeen.set(page, ino)
    const [owner, place] = [P.INODE, P.INDEX].map(
      (field) => w[at.pageTable + page * P.WORDS + field]!,
    )
    if (owner !== ino || place !== index)
      say(`page ${page} is number ${index} of ${ino}, and says ${place} of ${owner}`)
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
      // Whoever gets the row for a new file counts on that. A link has its text in the first of these places.
      if ([I.DIRECT, I.INDIRECT, I.DOUBLE].some((place) => w[r + place] !== 0))
        say(`free inode ${ino} has something of a file`)
      continue
    }
    if (freeInodes.has(ino)) say(`inode ${ino} used and free`)
    if ((w[r + I.DIRTY] !== 0) !== dirtyInodes.has(ino))
      say(`inode ${ino} says wrongly whether the disk has it`)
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
      own(w[r + I.DIRECT + i]!, ino, i)
    }
    const map = (page: number, index: number, use: (entry: number, i: number) => void): void => {
      own(page, ino, index)
      if (page > 0 && volumeIn(w, at, ino) !== FIRST_VOLUME) maps++
      if (page > 0) for (let i = 0; i < PAGE_WORDS; i++) use(w[at.page + page * PAGE_WORDS + i]!, i)
    }
    const from = (first: number) => (page: number, i: number) => own(page, ino, first + i)
    map(w[r + I.INDIRECT]!, MapPage.FIRST, from(DIRECT_PAGES))
    map(w[r + I.DOUBLE]!, MapPage.MAPS, (middle, i) =>
      map(middle, MapPage.OTHERS - i, from(DIRECT_PAGES + (i + 1) * PAGE_WORDS)),
    )
  }
  const { inodes, slots: slotsUsed } = countOfMemory(store)
  if (w[Head.MEMORY_INODES] !== inodes)
    say(`${w[Head.MEMORY_INODES]} inodes of files in memory counted, there are ${inodes}`)
  if (w[Head.MEMORY_SLOTS] !== slotsUsed)
    say(`${w[Head.MEMORY_SLOTS]} slots of files in memory counted, there are ${slotsUsed}`)
  if (w[mountRow(FIRST_VOLUME) + MountField.MAPS] !== maps)
    say(
      `${w[mountRow(FIRST_VOLUME) + MountField.MAPS]} maps of files in memory counted, there are ${maps}`,
    )
  // The first row counts the pages of all others, except of those that have their own room.
  const common = volumesOf(w).filter((volume) => !hasOwnRoom(w, volume))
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
  const { held, aside } = heldPages(w, at, say)
  inUse("page", Head.PAGE_HIGH, pagesSeen.keys())
  inUse("page for a write", Head.PAGE_HIGH, held)
  inUse("page set aside", Head.PAGE_HIGH, aside)
  let waiting = 0
  for (let page = 1; page < w[Head.PAGE_HIGH]!; page++) {
    const state = w[at.pageTable + page * P.WORDS + P.STATE]!
    const isMarked = !freePages.has(page) && (state & PageState.HELD) !== 0
    if (isMarked !== held.has(page))
      say(
        `page ${page} is ${isMarked ? "marked, and nobody has taken it" : "taken, and not marked"}`,
      )
    if (held.has(page) && (pagesSeen.has(page) || freePages.has(page)))
      say(`page ${page} is taken for a write and ${freePages.has(page) ? "free" : "in a file"}`)
    if (aside.has(page) && freePages.has(page)) say(`page ${page} is set aside and free`)
    const dropped = !freePages.has(page) && (state & PageState.DROPPED) !== 0
    if (dropped) waiting++
    const isDirty = (state & PageState.DIRTY) !== 0
    if (!freePages.has(page) && isDirty !== dirtyPages.has(page))
      say(`page ${page} says wrongly whether the disk has it`)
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
  // A page set aside is already counted in its file or among the dropped pages.
  const left = at.pages - 1 - pagesSeen.size - waiting - held.size
  if (w[Head.PAGES_LEFT] !== left) say(`${w[Head.PAGES_LEFT]} pages left, want ${left}`)
  if (w[Head.DIRTY_PAGE_COUNT] !== dirtyPages.size)
    say(`${w[Head.DIRTY_PAGE_COUNT]} dirty pages, list has ${dirtyPages.size}`)
  return bad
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
/** Answers what the hash of a name has to be. */
function hasherOf({ w, at }: Pick<Tables, "w" | "at">): (dentry: number) => number {
  const name = new Int32Array(Math.ceil(LONGEST_NAME / Int32Array.BYTES_PER_ELEMENT))
  const bytes = new Uint8Array(name.buffer)
  return (dentry) => {
    const row = at.dentry + dentry * D.WORDS
    const length = Math.min(w[row + D.LENGTH]! & NAME_LENGTH, LONGEST_NAME)
    name.fill(0)
    if (length <= INLINE_NAME_WORDS * 4) name.set(w.subarray(row + D.NAME, row + D.WORDS))
    else copyOverflow(w, at, w[row + D.NAME]!, name)
    // Behind its end a name of before may be left.
    bytes.fill(0, length)
    return hashOf(name, length)
  }
}
/** Puts what the slots from `first` on have one behind the other, as far as there is room. */
function copyOverflow(w: Int32Array, at: Layout, first: number, into: Int32Array): void {
  let slot = first
  for (let done = 0; slot > 0 && done < into.length; done += OVERFLOW_WORDS) {
    const from = at.dentry + slot * D.WORDS + OverflowField.NAME
    into.set(w.subarray(from, from + Math.min(OVERFLOW_WORDS, into.length - done)), done)
    slot = w[at.dentry + slot * D.WORDS + OverflowField.NEXT]!
  }
}

/** Only the disk Worker also uses its list for frozen copies. Each page may be in one list, once. */
function heldPages(w: Int32Array, at: Layout, say: (what: string) => void) {
  const held = new Set<number>()
  const aside = new Set<number>()
  for (let first: number = Head.HELD; first < Head.LOADS; first++)
    for (let page = w[first]!; page !== 0; page = w[at.pageTable + page * P.WORDS + P.AGAIN]!) {
      if (!(page > 0 && page < at.pages)) {
        say(`invalid page ${page} on a Worker's list`)
        break
      }
      if (held.has(page) || aside.has(page)) {
        say(`page ${page} is taken twice`)
        break
      }
      const state = w[at.pageTable + page * P.WORDS + P.STATE]!
      if (first !== Head.HELD + DISK_OWNER || state === PageState.HELD) {
        held.add(page)
        continue
      }
      if (state !== PageState.FROZEN && state !== (PageState.FROZEN | PageState.DROPPED)) {
        say(`page ${page} has invalid state ${state} on the disk Worker's list`)
        break
      }
      aside.add(page)
    }
  return { held, aside }
}

/** The names in the directory with this row, each once. */
function namesIn({ w, at }: Tables, row: number): ReadonlySet<number> {
  const names = new Set<number>()
  let name = w[row + I.FIRST]!
  while (name > 0 && name < at.dentries && !names.has(name)) {
    names.add(name)
    name = w[at.dentry + name * D.WORDS + D.NEXT]!
  }
  return names
}
/** The inodes of all volumes in memory, and the slots that their names, links and sources take. */
function countOfMemory(store: Tables): { inodes: number; slots: number } {
  const { w, at } = store
  const isInMemory = (ino: number): boolean => volumeIn(w, at, ino) !== FIRST_VOLUME
  let inodes = 0
  let slots = 0
  for (let ino = 1; ino < w[Head.INODE_HIGH]!; ino++) {
    const r = at.inode + ino * I.WORDS
    const type = w[r + I.MODE]! >>> 16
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
