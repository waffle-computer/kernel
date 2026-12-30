/**
 * Pages of files in memory for which the page cache has no room, with the core in Rust. Their bytes are in this Worker's own memory,
 * and the core says which ones go there and come back.
 */
import { isFailedAllocation } from "../../../proc/intrinsics/allocation.ts"
import type { Given, Helpers } from "../../../store/disk/helpers.ts"
import {
  FIRST_VOLUME,
  Head,
  InodeField,
  PAGE,
  PageField,
  PLACES_LOST_LEAST,
  PLACES_LOST_SHARE,
} from "../../tables/store.ts"
import { MemoryPlaces } from "../../../store/cache/memory-places.ts"
import type { DiskCore, Kept } from "./disk.ts"

/** Places that one step looks at. */
const STEP_PLACES = 4096
/** Nobody goes through the places now. */
const AT_REST = 0
/** A browser without memory is not asked for more before this. It looks for some each time, and that can take longer than a save. */
const ASK_AGAIN_MS = 1000

/** `MemoryPages` with the core in Rust. */
export class MemoryInRust implements Readonly<Helpers["memory"]> {
  readonly places: MemoryPlaces
  private readonly bytes: Uint8Array
  /** The place to look at next. */
  private next = AT_REST
  /** So many places can be in use. For a while after a refusal it is as many as were then. */
  private most: number
  private askAgainAt = 0
  constructor(
    private readonly core: DiskCore,
    private readonly given: Pick<Given, "w" | "at" | "places">,
  ) {
    const { w, at, places } = given
    const from = at.page * Int32Array.BYTES_PER_ELEMENT + w.byteOffset
    this.places = new MemoryPlaces(places)
    this.most = places
    this.bytes = new Uint8Array(w.buffer, from, at.pages * PAGE)
  }
  private bytesOf(page: number): Uint8Array {
    return this.bytes.subarray(page * PAGE, (page + 1) * PAGE)
  }

  has(row: number): boolean {
    const { w, at } = this.given
    return w[at.inode + row * InodeField.WORDS + InodeField.VOLUME] !== FIRST_VOLUME
  }

  /** Keeps the bytes of these pages, that the core has frozen for this. Answers how many have left the cache. */
  putAside(pages: Int32Array): number {
    const kept = pages.map((page) => this.placeFor(page))
    const unwanted = this.core.settleAside(kept)
    for (const place of unwanted) this.places.free(place)
    return kept.filter((place) => place !== 0).length - unwanted.length
  }
  private get hasPlace(): boolean {
    const { places } = this
    if (places.used < this.most) return true
    if (places.isFull || performance.now() < this.askAgainAt) return false
    this.most = places.limit
    return true
  }
  /** Where the bytes of a page are from now on, or 0 when there is no room for them. Nobody changes a frozen page or whose it is. */
  private placeFor(page: number): number {
    if (!this.hasPlace) return 0
    const { places } = this
    const { w, at } = this.given
    const row = at.pageTable + page * PageField.WORDS
    try {
      return places.put(w[row + PageField.INODE]!, w[row + PageField.INDEX]!, this.bytesOf(page))
    } catch (error) {
      if (!isFailedAllocation(error)) throw error
      // The browser has no more memory. The page stays where it is.
      this.most = places.used
      this.askAgainAt = performance.now() + ASK_AGAIN_MS
      return 0
    }
  }

  /** Brings those of `count` pages of a file back that are here. 0, or -errno. */
  bring(row: number, first: number, count: number): number {
    const { core, places } = this
    const expected = core.expectAside(row, first, count)
    if (typeof expected === "number") return expected
    for (const { page, place } of expected) this.bytesOf(page).set(places.page(place))
    if (expected.length === 0) return 0
    for (const place of core.asideArrived(row)) places.free(place)
    return 0
  }

  /** Looks through some places for lost ones, if there are enough of them. False when there is nothing to do. */
  step(): boolean {
    if (this.next === AT_REST && !this.isDue) return false
    this.look()
    return true
  }
  private get lost(): number {
    return Atomics.load(this.given.w, Head.PLACES_LOST)
  }
  private get isDue(): boolean {
    const { lost } = this
    const { used } = this.places
    const enough = Math.max(PLACES_LOST_LEAST, used * PLACES_LOST_SHARE)
    return lost > 0 && lost >= Math.min(used, enough)
  }
  private look(): void {
    const { places } = this
    const isFirst = this.next === AT_REST
    const from = isFirst ? 1 : this.next
    const end = Math.min(from + STEP_PLACES, places.last + 1)
    const kept: Kept[] = []
    for (let place = from; place < end; place++) {
      const row = places.rowOf(place)
      if (row !== 0) kept.push({ row, index: places.indexOf(place), place })
    }
    for (const place of this.core.whichAreLost(kept, isFirst)) places.free(place)
    this.next = end > places.last ? AT_REST : end
  }
  /** When there is no place for another page, looks for lost ones now. */
  makeRoom(): void {
    if (this.lost === 0 || this.hasPlace) return
    this.next = AT_REST
    do this.look()
    while (this.next !== AT_REST)
  }
}
