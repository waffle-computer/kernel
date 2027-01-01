/** Pages that are saved leave memory and come back, with the core in Rust. Which ones, and what the disk has of them, is said here. */
import { HandleLost } from "../../../store/disk/disk-file.ts"
import type { Given, PageCache } from "../../../store/disk/helpers.ts"
import { checksum } from "../../../store/log/checksum.ts"
import { Errno } from "../../tables/files.ts"
import { Head, PAGE, PAGE_WORDS, COLD_MAP, MapPage } from "../../tables/store.ts"
import { firstOf, LOAD_AHEAD, mapFor } from "../../tables/disk.ts"
import type { DiskCore, PagesExpected, PagesGone } from "./disk.ts"
import type { MemoryInRust } from "./memory.ts"

/** So many pages are looked at before others get the lock. */
const LOOKS = 1024
/** With fewer than one page of so many free, some leave until one of so many is. */
const [FEW, ENOUGH] = [4, 2] as const
/** One load may bring as many as one of so many. */
const MOST_OF_ALL = 8

export class PagesInRust implements PageCache {
  evicted = 0
  loaded = 0
  /** The last time that room was made, pages stayed only for programs that have asked for them. */
  keepsSome = false
  private hand = 1
  private readonly bytes: Uint8Array
  private readonly incoming = new Uint8Array(LOAD_AHEAD * PAGE)
  private readonly incomingWords = new Int32Array(this.incoming.buffer)
  private readonly sums = new Int32Array(LOAD_AHEAD)
  private readonly entries = new Int32Array(PAGE_WORDS)
  constructor(
    private readonly core: DiskCore,
    private readonly given: Omit<Given, "places" | "isTreeCurrent">,
    private readonly memory: MemoryInRust,
  ) {
    const { w, at } = given
    const from = at.page * Int32Array.BYTES_PER_ELEMENT + w.byteOffset
    this.bytes = new Uint8Array(w.buffer, from, at.pages * PAGE)
  }

  /** With few pages free, or fewer than `wanted`, those that nobody uses leave until enough are. */
  makeRoom(wanted = 0): void {
    this.keepsSome = false
    const { pages } = this.given.at
    if (this.free >= Math.max(Math.floor(pages / FEW), wanted)) return
    this.keepsSome = this.answersStay()
    this.memory.makeRoom()
    const enough = Math.floor(pages / ENOUGH)
    // One in use gets a second chance.
    const most = 2 * pages
    for (let seen = 0; seen < most && this.free < enough;) {
      const looked = this.letGo(this.hand, Math.min(most - seen, LOOKS), enough)
      this.hand = looked.hand
      seen += looked.seen
      this.keepsSome ||= looked.kept > 0
    }
  }
  /** Answers to those who list a directory have pages too. Those that nobody waits for leave. Only this Worker ever puts one there. */
  private answersStay(): boolean {
    return this.given.w[Head.ANSWERS_FIRST] !== 0 && this.core.takeAnswersBack() > 0
  }
  /** Whether that many pages are free, after some have left. */
  hasRoom(pages: number): boolean {
    this.makeRoom(pages)
    return this.free >= pages
  }
  private get free(): number {
    return Atomics.load(this.given.w, Head.PAGES_LEFT)
  }
  /** Looks at up to `most` pages behind `hand`. */
  letGo(hand: number, most: number, enough: number): Omit<PagesGone, "gone" | "aside"> {
    const { gone, aside, ...looked } = this.core.letPagesGo(hand, most, enough)
    this.evicted += gone
    if (aside.length > 0) this.evicted += this.memory.putAside(aside)
    return looked
  }

  /** Brings a page in, with those after it that lie behind it on disk. 0, or -errno. */
  load(inode: number, first: number, wanted: number): number {
    const { pages } = this.given.at
    const all = Math.max(1, Math.floor(pages / MOST_OF_ALL))
    const most = Math.min(Math.max(wanted, 1), LOAD_AHEAD, all)
    // Not later: a map that was just brought in names nothing in memory yet, so it would go again.
    this.makeRoom()
    if (this.memory.has(inode)) return this.memory.bring(inode, first, most)
    for (;;) {
      const expected = this.core.expectPages(inode, first, most)
      if (typeof expected === "number") return expected
      if (expected.map === 0) return expected.pages.length === 0 ? 0 : this.bring(expected)
      if (!this.readMap(expected)) return -Errno.IO
      const errno = this.core.putMap(expected, this.entries)
      if (errno < 0) return errno
    }
  }
  private bring(expected: PagesExpected): number {
    const count = this.fill(expected)
    this.loaded += this.core.pagesArrived(expected, count)
    return count === 0 ? -Errno.IO : 0
  }
  /** Answers how many of the pages have their bytes. */
  private fill(expected: PagesExpected): number {
    try {
      const count = this.readable(expected)
      for (const [i, page] of expected.pages.subarray(0, count).entries())
        this.bytes.set(this.incoming.subarray(i * PAGE, (i + 1) * PAGE), page * PAGE)
      return count
    } catch (error) {
      this.core.pagesArrived(expected, 0)
      throw error
    }
  }
  /** So many of the pages could be read. One of them may be damaged, and perhaps not the one that is needed. */
  private readable(expected: PagesExpected): number {
    const { length } = expected.pages
    if (this.readBlocks(expected, length)) return length
    return length > 1 && this.readBlocks(expected, 1) ? 1 : 0
  }
  /** False when the disk does not have what was written there. */
  private readBlocks({ file, first, block }: PagesExpected, count: number): boolean {
    const { given, incoming, incomingWords, sums } = this
    try {
      given.index.sums(file, first, count, sums)
      given.file.read(incoming.subarray(0, count * PAGE), { at: block * PAGE })
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
    for (let i = 0; i < count; i++) {
      const sum = checksum(incomingWords, i * PAGE_WORDS, (i + 1) * PAGE_WORDS, block + i)
      if (sum !== sums[i]) return false
    }
    return true
  }

  /** What the tree says for a page of a file's map. */
  private readMap({ file, map }: PagesExpected): boolean {
    const { index } = this.given
    try {
      this.entries.fill(0)
      if (map === MapPage.MAPS) index.stretches(file, (first, last) => this.markMaps(first, last))
      else index.places(file, firstOf(map), this.entries)
      return true
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
  }
  /** Pages `first` to `last` of a file are, at least in part, on disk. */
  private markMaps(first: number, last: number): void {
    for (let map = mapFor(last); map <= mapFor(first) && map <= MapPage.OTHERS; map++)
      this.entries[MapPage.OTHERS - map] = COLD_MAP
  }
}
