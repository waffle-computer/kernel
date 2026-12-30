import { Errno, FileType } from "../../../../tables/files.ts"
import { freePage, type Locked } from "./changes.ts"
import { FIRST_VOLUME, Head, InodeField as I, type Layout, PAGE, PAGE_WORDS, PageField as P, PLACES_LOST_LEAST, PLACES_LOST_SHARE } from "../../../../tables/store.ts"
import type { MemoryPlaces } from "../../../../../store/cache/memory-places.ts"
import { fillPage, repoint, slotOf, takePage } from "./page-cache.ts"

/** Places that one step looks at. */
const STEP_PLACES = 4096

/**
 * Pages of volumes in memory that are not in the cache. No tree knows them: the map of their file has the place, below
 * zero. A page is here or in the cache and never in both, so nobody has to know which ones have changed.
 *
 * Programs never free a place. They only count one that no map names any more, and this Worker finds it. So a change that
 * is undone has given nothing away.
 */
export class MemoryPages {
  private readonly bytes: Uint8Array
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly locked: Locked,
    readonly places: MemoryPlaces,
  ) {
    this.bytes = new Uint8Array(w.buffer, w.byteOffset)
  }

  has(row: number): boolean {
    return this.w[this.at.inode + row * I.WORDS + I.VOLUME] !== FIRST_VOLUME
  }
  /** Where the map of a file in memory names a page, or 0. The row can have something else by now. */
  private slotFor(row: number, index: number): number {
    const { w, at } = this
    const inode = at.inode + row * I.WORDS
    if (!this.has(row) || w[inode + I.MODE]! >>> 16 !== FileType.FILE) return 0
    return Math.max(0, slotOf(w, at, inode, index))
  }
  private inCache(page: number): Uint8Array {
    const from = (this.at.page + page * PAGE_WORDS) * 4
    return this.bytes.subarray(from, from + PAGE)
  }

  /** Take a page out of the cache. False when it stays. With the lock held. */
  putAside(page: number, r: number): boolean {
    const { w, places } = this
    const row = w[r + P.INODE]!
    const index = w[r + P.INDEX]!
    const slot = this.slotFor(row, index)
    // One on the free list still says whose it was.
    if (slot === 0 || w[slot] !== page || places.isFull) return false
    repoint(w, this.at, row, slot, -places.put(row, index, this.inCache(page)))
    freePage(w, r, page)
    return true
  }

  /** Bring those of `count` pages back that are here. 0, or -errno. */
  bring(row: number, first: number, count: number): number {
    return this.locked(() => {
      for (let index = first; index < first + count; index++) {
        const isThere = this.bringOne(row, index)
        if (!isThere) return index === first ? -Errno.NOSPC : 0
      }
      return 0
    })
  }
  /** False when there is no free page. */
  private bringOne(row: number, index: number): boolean {
    const { w, at, places } = this
    const slot = this.slotFor(row, index)
    const place = slot === 0 ? 0 : -w[slot]!
    // Cut, replaced or brought back meanwhile: the caller looks again.
    if (place <= 0) return true
    if (places.rowOf(place) !== row || places.indexOf(place) !== index) throw new Error(`place ${place} is not that of page ${index} of ${row}`)
    const page = takePage(w, at)
    if (page === 0) return false
    fillPage(w, at, page, row, index, 0)
    // The read that asked for it does not count as another use.
    w[at.pageTable + page * P.WORDS + P.USED] = -1
    this.inCache(page).set(places.page(place))
    repoint(w, at, row, slot, page)
    places.free(place)
    return true
  }

  /** The place to look at next, or 0 while nobody looks. */
  private next = 0
  /** Look through some places for lost ones, if there are enough of them. False when there is nothing to do. */
  step(): boolean {
    if (this.next === 0 && !this.isDue()) return false
    this.locked(() => this.look())
    return true
  }
  private isDue(): boolean {
    const lost = Atomics.load(this.w, Head.PLACES_LOST)
    const { used } = this.places
    return lost > 0 && (lost >= used || lost >= Math.max(PLACES_LOST_LEAST, used * PLACES_LOST_SHARE))
  }
  private look(): void {
    const { w, places } = this
    if (this.next === 0) {
      w[Head.PLACES_LOST] = 0
      this.next = 1
    }
    const end = this.next + STEP_PLACES
    while (this.next < end && this.next <= places.last) {
      if (this.isLost(this.next)) places.free(this.next)
      this.next++
    }
    if (this.next > places.last) this.next = 0
  }
  /** Only this file's map can name a place, so nobody else has to be asked. */
  private isLost(place: number): boolean {
    const row = this.places.rowOf(place)
    if (row === 0) return false
    const slot = this.slotFor(row, this.places.indexOf(place))
    return slot === 0 || this.w[slot] !== -place
  }
  /** When all places are taken, look for lost ones now. */
  makeRoom(): void {
    if (!this.places.isFull || Atomics.load(this.w, Head.PLACES_LOST) === 0) return
    this.next = 0
    do this.locked(() => this.look())
    while (this.next !== 0)
  }
}
