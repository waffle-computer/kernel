import { Errno } from "../store.ts"
import { freePage, type Locked } from "./changes.ts"
import { checksum } from "./checksum.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import type { Index } from "./index.ts"
import type { MemoryPages } from "./memory-pages.ts"
import { COLD_MAP, DIRECT_PAGES, fileAt, Head, InodeField as I, type Layout, MapPage, NO_CUT, PAGE, PAGE_WORDS, PageField as P } from "./layout.ts"

/** Consecutive pages that one load brings in, at most. */
export const LOAD_AHEAD = 64
/** Pages that are copied before others get the lock. */
const STEP_COPIES = 64

/** Pages that are saved can leave memory, and come back when a program needs them. So can the maps that name them. */
export class PageCache {
  private readonly bytes: Uint8Array
  evicted = 0
  loaded = 0
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly locked: Locked,
    private readonly file: DiskFile,
    private readonly index: Index,
    private readonly memory: MemoryPages,
  ) {
    this.bytes = new Uint8Array(w.buffer, w.byteOffset)
  }

  private hand = 1
  /**
   * With less than a quarter of the pages free, or fewer than `wanted`, let saved ones and those of files in memory go until
   * half are. One in use gets a second chance.
   */
  makeRoom(wanted = 0): void {
    const { w, at } = this
    if (Atomics.load(w, Head.PAGES_LEFT) >= Math.max(at.pages >> 2, wanted)) return
    this.memory.makeRoom()
    for (let seen = 0; seen < 2 * at.pages && Atomics.load(w, Head.PAGES_LEFT) < at.pages >> 1; ) seen += this.locked(() => this.evictSome(2 * at.pages - seen))
  }
  /** Look at no more than `most` pages, and answer how many it were. */
  private evictSome(most: number): number {
    const { w, at } = this
    let seen = 0
    for (let copied = 0; seen < most && copied < STEP_COPIES && w[Head.PAGES_LEFT]! < at.pages >> 1; seen++) {
      this.hand = this.hand + 1 >= w[Head.PAGE_HIGH]! ? 1 : this.hand + 1
      if (this.evict(this.hand)) copied++
    }
    return seen
  }
  /** Whether that many pages are free, after some have left. */
  hasRoom(pages: number): boolean {
    this.makeRoom(pages)
    return Atomics.load(this.w, Head.PAGES_LEFT) >= pages
  }

  /** True when it was copied. */
  private evict(page: number): boolean {
    const { w, at } = this
    const r = at.pageTable + page * P.WORDS
    if (w[r + P.INDEX]! < 0) return this.evictMap(page, r)
    const row = w[r + P.INODE]!
    const isInMemory = this.memory.has(row)
    const place = w[r + P.PLACE]!
    if (w[r + P.STATE] !== 0 || (place === 0 && !isInMemory)) return false
    if (w[r + P.USED]! > 0) {
      w[r + P.USED] = 0
      return false
    }
    if (isInMemory) {
      const isAside = this.memory.putAside(page, r)
      if (isAside) this.evicted++
      return isAside
    }
    const slot = slotOf(w, at, at.inode + row * I.WORDS, w[r + P.INDEX]!)
    if (slot <= 0 || w[slot] !== page) throw new Error(`page ${page} is not where its file has it`)
    repoint(w, at, row, slot, -place)
    freePage(w, r, page)
    this.evicted++
    return false
  }

  /** A map can go when no page it names is in memory, and the tree has all it says: nothing was cut off since the last commit. */
  private evictMap(page: number, r: number): false {
    const { w, at } = this
    const row = w[r + P.INODE]!
    const inode = at.inode + row * I.WORDS
    // The tree knows other files by the numbers that those in memory have.
    if (this.memory.has(row)) return false
    if (w[inode + I.DIRTY] !== 0 || w[inode + I.CUT] !== NO_CUT) return false
    const pointer = pointerOf(w, at, inode, w[r + P.INDEX]!)
    // One on the free list still has the index it had.
    if (pointer <= 0 || w[pointer] !== page) return false
    const first = at.page + page * PAGE_WORDS
    for (let i = first; i < first + PAGE_WORDS; i++) if (w[i]! > 0) return false
    repoint(w, at, row, pointer, COLD_MAP)
    freePage(w, r, page)
    return false
  }

  private readonly incoming = new Uint8Array(LOAD_AHEAD * PAGE)
  private readonly incomingWords = new Int32Array(this.incoming.buffer)
  private readonly sums = new Int32Array(LOAD_AHEAD)
  /** Bring a page in, with those after it that lie behind it on disk. 0, or -errno. */
  load(ino: number, first: number, wanted: number): number {
    const most = Math.min(Math.max(wanted, 1), LOAD_AHEAD, Math.max(1, this.at.pages >> 3))
    // Not later: a map that was just brought in names nothing in memory yet, so it would go again.
    this.makeRoom()
    if (this.memory.has(ino)) return this.memory.bring(ino, first, most)
    const errno = this.bringMaps(ino, first)
    if (errno !== 0) return errno
    const { block, found } = this.locked(() => this.placedAt(ino, first, most))
    if (found === 0) return 0
    let count = found
    if (!this.readBlocks(ino, first, block, count)) {
      // One of them is damaged, perhaps not the one that is needed.
      count = 1
      if (found === 1 || !this.readBlocks(ino, first, block, count)) return -Errno.IO
    }
    return this.locked(() => {
      let errno = 0
      for (let i = 0; i < count && errno === 0; i++) errno = this.arrive(ino, first + i, block + i, i)
      return errno
    })
  }

  /** Where the map of a saved file names a page. 0 also when the row has a file in memory by now, whose map names other places. */
  private savedSlot(ino: number, index: number): number {
    return this.memory.has(ino) ? 0 : slotOf(this.w, this.at, this.at.inode + ino * I.WORDS, index)
  }
  private placedAt(ino: number, first: number, most: number): { block: number; found: number } {
    const place = (i: number): number => {
      const slot = this.savedSlot(ino, first + i)
      return slot <= 0 ? 0 : -this.w[slot]!
    }
    const block = place(0)
    let found = 0
    while (block > 0 && found < most && place(found) === block + found) found++
    return { block, found }
  }

  private readonly entries = new Int32Array(PAGE_WORDS)
  /** Make the maps that lead to a page of a file, if they are not in memory. 0, or -errno. */
  private bringMaps(ino: number, index: number): number {
    const inode = this.at.inode + ino * I.WORDS
    for (;;) {
      const map = this.locked(() => coldMapFor(this.w, this.at, inode, index))
      if (map === 0) return 0
      if (!this.readMap(ino, map)) return -Errno.IO
      const isThere = this.locked(() => this.putMap(ino, inode, map))
      if (!isThere) return -Errno.NOSPC
    }
  }

  private readMap(ino: number, map: number): boolean {
    try {
      this.entries.fill(0)
      const file = fileAt(this.w, this.at, ino)
      if (map === MapPage.MAPS) this.index.stretches(file, (first, last) => this.markMaps(first, last))
      else this.index.places(file, firstOf(map), this.entries)
      return true
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
  }
  /** Pages `first` to `last` of a file are, at least in part, on disk. */
  private markMaps(first: number, last: number): void {
    for (let map = mapFor(last); map <= mapFor(first) && map <= MapPage.OTHERS; map++) this.entries[MapPage.OTHERS - map] = COLD_MAP
  }

  /** False when there is no free page. */
  private putMap(ino: number, inode: number, map: number): boolean {
    const { w, at } = this
    const pointer = pointerOf(w, at, inode, map)
    // Cut off meanwhile.
    if (pointer <= 0 || w[pointer] !== COLD_MAP) return true
    const page = takePage(w, at)
    if (page === 0) return false
    fillPage(w, at, page, ino, map, 0)
    const to = at.page + page * PAGE_WORDS
    w.set(this.entries, to)
    // The tree still has what was cut off since the last commit.
    const cut = w[inode + I.CUT]!
    for (let i = 0; i < PAGE_WORDS; i++) if (firstOf(map, i) >= cut) w[to + i] = 0
    repoint(w, at, ino, pointer, page)
    return true
  }

  /** False when the disk does not have what was written there. */
  private readBlocks(ino: number, first: number, block: number, count: number): boolean {
    try {
      this.index.sums(fileAt(this.w, this.at, ino), first, count, this.sums)
      this.file.read(this.incoming.subarray(0, count * PAGE), { at: block * PAGE })
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
    for (let i = 0; i < count; i++) if (checksum(this.incomingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i) !== this.sums[i]) return false
    return true
  }

  private arrive(ino: number, index: number, block: number, i: number): number {
    const { w, at } = this
    const slot = this.savedSlot(ino, index)
    // Cut, replaced or loaded meanwhile: nothing to do, the caller looks again.
    if (slot <= 0 || w[slot] !== -block) return 0
    const page = takePage(w, at)
    if (page === 0) return i === 0 ? -Errno.NOSPC : 0
    fillPage(w, at, page, ino, index, block)
    // The read that asked for it does not count as another use.
    w[this.at.pageTable + page * P.WORDS + P.USED] = -1
    this.bytes.set(this.incoming.subarray(i * PAGE, (i + 1) * PAGE), (this.at.page + page * PAGE_WORDS) * 4)
    repoint(w, at, ino, slot, page)
    this.loaded++
    return 0
  }
}

/** A free page, or 0. With the lock held, as the next two. */
export function takePage(w: Int32Array, at: Layout): number {
  let page = w[Head.PAGE_FREE]!
  if (page !== 0) w[Head.PAGE_FREE] = w[at.pageTable + page * P.WORDS + P.NEXT]!
  else if (w[Head.PAGE_HIGH]! < at.pages) page = w[Head.PAGE_HIGH]!++
  if (page !== 0) w[Head.PAGES_LEFT]!--
  return page
}
export function fillPage(w: Int32Array, at: Layout, page: number, row: number, index: number, block: number): void {
  const r = at.pageTable + page * P.WORDS
  w[r + P.STATE] = 0
  w[r + P.INODE] = row
  w[r + P.INDEX] = index
  w[r + P.PLACE] = block
  w[r + P.USED] = 0
}
/** Change one page of a file's map so that a reader at work reads again. */
export function repoint(w: Int32Array, at: Layout, row: number, slot: number, to: number): void {
  const sequence = at.inode + row * I.WORDS + I.SEQ
  Atomics.store(w, sequence, w[sequence]! + 1)
  Atomics.store(w, slot, to)
  Atomics.store(w, sequence, w[sequence]! + 1)
}

/** Word `within` of the map page that `pointer` names, or 0 for a missing one, or `COLD_MAP`. `pointer` may be such an answer itself. */
function wordOf(w: Int32Array, at: Layout, pointer: number, within: number): number {
  const page = pointer <= 0 ? pointer : w[pointer]!
  return page <= 0 ? page : at.page + page * PAGE_WORDS + within
}
/** The word that names page `index` of the file with inode `r`, 0 when a map page on the way is missing, or `COLD_MAP`. */
export function slotOf(w: Int32Array, at: Layout, r: number, index: number): number {
  if (index < DIRECT_PAGES) return r + I.DIRECT + index
  return wordOf(w, at, pointerOf(w, at, r, mapFor(index)), (index - DIRECT_PAGES) % PAGE_WORDS)
}
/** The word that names a map page, with the same answers. */
function pointerOf(w: Int32Array, at: Layout, r: number, map: number): number {
  if (map === MapPage.FIRST) return r + I.INDIRECT
  return map === MapPage.MAPS ? r + I.DOUBLE : wordOf(w, at, r + I.DOUBLE, MapPage.OTHERS - map)
}
/** Which map page names page `index` of a file. Those further on in a file have lower numbers. */
export function mapFor(index: number): number {
  const which = Math.floor((index - DIRECT_PAGES) / PAGE_WORDS)
  return which <= 0 ? MapPage.FIRST : MapPage.OTHERS - which + 1
}
/** The first page of a file that entry `entry` of a map page leads to. */
export function firstOf(map: number, entry = 0): number {
  if (map === MapPage.FIRST) return DIRECT_PAGES + entry
  return map === MapPage.MAPS ? DIRECT_PAGES + (entry + 1) * PAGE_WORDS : DIRECT_PAGES + (MapPage.OTHERS - map + 1) * PAGE_WORDS + entry
}
/** The map page to bring in next on the way to page `index`, or 0. */
function coldMapFor(w: Int32Array, at: Layout, r: number, index: number): number {
  if (index < DIRECT_PAGES || slotOf(w, at, r, index) !== COLD_MAP) return 0
  const map = mapFor(index)
  return map !== MapPage.FIRST && w[r + I.DOUBLE] === COLD_MAP ? MapPage.MAPS : map
}
/** Note in a file's inode that there can be maps for its pages up to `last`, without making them. */
export function markCold(w: Int32Array, r: number, last: number): void {
  if (last >= DIRECT_PAGES) w[r + I.INDIRECT] = COLD_MAP
  if (last >= DIRECT_PAGES + PAGE_WORDS) w[r + I.DOUBLE] = COLD_MAP
}
