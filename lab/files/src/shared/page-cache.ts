import { Errno } from "../store.ts"
import { freePage, type Locked } from "./changes.ts"
import { checksum } from "./checksum.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import type { Index } from "./index.ts"
import { COLD_MAP, DIRECT_PAGES, fileAt, FIRST_VOLUME, Head, InodeField as I, type Layout, MapPage, NO_CUT, PAGE, PAGE_WORDS, PageField as P } from "./layout.ts"

/** Consecutive pages that one load brings in, at most. */
const LOAD_AHEAD = 64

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
  ) {
    this.bytes = new Uint8Array(w.buffer, w.byteOffset)
  }

  private hand = 1
  /** With less than a quarter of the pages free, let saved ones go until half are. One in use gets a second chance. */
  makeRoom(): void {
    const w = this.w
    if (Atomics.load(w, Head.PAGES_LEFT) >= this.at.pages >> 2) return
    this.locked(() => {
      for (let seen = 0; seen < 2 * this.at.pages && w[Head.PAGES_LEFT]! < this.at.pages >> 1; seen++) {
        this.hand = this.hand + 1 >= w[Head.PAGE_HIGH]! ? 1 : this.hand + 1
        this.evict(this.hand)
      }
    })
  }

  private evict(page: number): void {
    const w = this.w
    const r = this.at.pageTable + page * P.WORDS
    if (w[r + P.INDEX]! < 0) return this.evictMap(page, r)
    const place = w[r + P.PLACE]!
    if (place === 0 || w[r + P.STATE] !== 0) return
    if (w[r + P.USED]! > 0) {
      w[r + P.USED] = 0
      return
    }
    const inode = this.at.inode + w[r + P.INODE]! * I.WORDS
    const slot = slotOf(w, this.at, inode, w[r + P.INDEX]!)
    if (slot <= 0 || w[slot] !== page) throw new Error(`page ${page} is not where its file has it`)
    this.repoint(inode, slot, -place)
    freePage(w, r, page)
    this.evicted++
  }

  /** A map can go when no page it names is in memory, and the tree has all it says: nothing was cut off since the last commit. */
  private evictMap(page: number, r: number): void {
    const { w, at } = this
    const inode = at.inode + w[r + P.INODE]! * I.WORDS
    // The tree knows other files by the numbers that those in memory have.
    if (w[inode + I.VOLUME] !== FIRST_VOLUME) return
    if (w[inode + I.DIRTY] !== 0 || w[inode + I.CUT] !== NO_CUT) return
    const pointer = pointerOf(w, at, inode, w[r + P.INDEX]!)
    // One on the free list still has the index it had.
    if (pointer <= 0 || w[pointer] !== page) return
    const first = at.page + page * PAGE_WORDS
    for (let i = first; i < first + PAGE_WORDS; i++) if (w[i]! > 0) return
    this.repoint(inode, pointer, COLD_MAP)
    freePage(w, r, page)
  }

  /** Change one page of a file's map so that a reader at work reads again. */
  private repoint(inode: number, slot: number, to: number): void {
    const w = this.w
    Atomics.store(w, inode + I.SEQ, w[inode + I.SEQ]! + 1)
    Atomics.store(w, slot, to)
    Atomics.store(w, inode + I.SEQ, w[inode + I.SEQ]! + 1)
  }

  private readonly incoming = new Uint8Array(LOAD_AHEAD * PAGE)
  private readonly incomingWords = new Int32Array(this.incoming.buffer)
  private readonly sums = new Int32Array(LOAD_AHEAD)
  /** Bring a page in, with those after it that lie behind it on disk. 0, or -errno. */
  load(ino: number, first: number, wanted: number): number {
    const most = Math.min(Math.max(wanted, 1), LOAD_AHEAD, Math.max(1, this.at.pages >> 3))
    // Not later: a map that was just brought in names nothing in memory yet, so it would go again.
    this.makeRoom()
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

  private placedAt(ino: number, first: number, most: number): { block: number; found: number } {
    const inode = this.at.inode + ino * I.WORDS
    const place = (i: number): number => {
      const slot = slotOf(this.w, this.at, inode, first + i)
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
    const page = this.takePage()
    if (page === 0) return false
    this.fillPage(page, ino, map, 0)
    const to = at.page + page * PAGE_WORDS
    w.set(this.entries, to)
    // The tree still has what was cut off since the last commit.
    const cut = w[inode + I.CUT]!
    for (let i = 0; i < PAGE_WORDS; i++) if (firstOf(map, i) >= cut) w[to + i] = 0
    this.repoint(inode, pointer, page)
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

  private takePage(): number {
    const { w } = this
    let page = w[Head.PAGE_FREE]!
    if (page !== 0) w[Head.PAGE_FREE] = w[this.at.pageTable + page * P.WORDS + P.NEXT]!
    else if (w[Head.PAGE_HIGH]! < this.at.pages) page = w[Head.PAGE_HIGH]!++
    if (page !== 0) w[Head.PAGES_LEFT]!--
    return page
  }
  private fillPage(page: number, ino: number, index: number, block: number): void {
    const { w } = this
    const r = this.at.pageTable + page * P.WORDS
    w[r + P.STATE] = 0
    w[r + P.INODE] = ino
    w[r + P.INDEX] = index
    w[r + P.PLACE] = block
    w[r + P.USED] = 0
  }

  private arrive(ino: number, index: number, block: number, i: number): number {
    const w = this.w
    const inode = this.at.inode + ino * I.WORDS
    const slot = slotOf(w, this.at, inode, index)
    // Cut, replaced or loaded meanwhile: nothing to do, the caller looks again.
    if (slot <= 0 || w[slot] !== -block) return 0
    const page = this.takePage()
    if (page === 0) return i === 0 ? -Errno.NOSPC : 0
    this.fillPage(page, ino, index, block)
    // The read that asked for it does not count as another use.
    w[this.at.pageTable + page * P.WORDS + P.USED] = -1
    this.bytes.set(this.incoming.subarray(i * PAGE, (i + 1) * PAGE), (this.at.page + page * PAGE_WORDS) * 4)
    this.repoint(inode, slot, page)
    this.loaded++
    return 0
  }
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
function mapFor(index: number): number {
  const which = Math.floor((index - DIRECT_PAGES) / PAGE_WORDS)
  return which <= 0 ? MapPage.FIRST : MapPage.OTHERS - which + 1
}
/** The first page of a file that entry `entry` of a map page leads to. */
function firstOf(map: number, entry = 0): number {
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
