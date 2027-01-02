/**
 * Tables of the names that are only on the disk, with the core in Rust. This Worker fills their pages before anybody else can see them,
 * and the core makes them the table of a directory. See `away.rs`.
 */
import type { Given, PageCache } from "../../../store/disk/helpers.ts"
import { hashesIn } from "../../../store/disk/saved-names.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { Errno, FileType } from "../../tables/files.ts"
import { spread } from "../../tables/name-hash.ts"
import {
  Absent,
  ANSWER_PAGES,
  AWAY_COOKIE,
  AWAY_EMPTY,
  AWAY_FIRST_PAGE,
  AWAY_FULL,
  AWAY_FULL_OF,
  AWAY_HASH,
  AWAY_MOST_PAGES,
  AWAY_PAGES,
  AWAY_PLACES,
  AWAY_WORDS,
  fileAt,
  FIRST_VOLUME,
  Head,
  InodeField,
  PAGE_WORDS,
} from "../../tables/store.ts"
import type { DiskCore } from "./disk.ts"

/** Try this often when programs take the room that was just made. */
const ROOM_TRIES = 3
/** So many names fit into a page of a table. */
const MOST_IN_PAGE = (AWAY_PLACES * AWAY_FULL) / AWAY_FULL_OF
/** And so many when a table is made anew. The rest is for more names, and for places that are given up, before the next time. */
const FEW_IN_PAGE = AWAY_PLACES / 2

export class AwayInRust {
  constructor(
    private readonly core: DiskCore,
    private readonly given: Pick<Given, "w" | "at" | "index">,
    private readonly cache: Pick<PageCache, "hasRoom">,
  ) {}

  /**
   * Gives the directory in `row` a table of its names that are only on the disk, or a new one that has more room. The tree has to have
   * everything that was taken from memory. 0, also when there is no such directory any more, or -errno: `ENOSPC` when the cache has no
   * room for it now, and `ENOMEM` when it has too many names for any table.
   */
  make(row: number, most = AWAY_MOST_PAGES, admit?: (pages: number) => boolean): number {
    const { w, at } = this.given
    const inode = at.inode + row * InodeField.WORDS
    if (!this.isDirectory(inode)) return 0
    const file = fileAt(w, at, row)
    const isAnew = w[inode + InodeField.ABSENT] === Absent.SOME
    const count = w[inode + InodeField.COUNT]!
    if (pagesFor(count, isAnew, most) > most) return -Errno.NOMEM
    // Before it takes any page: the tree may have to be read for this.
    const names = this.namesOf(inode, file)
    if (!names) return -Errno.IO
    const found = names.length / AWAY_WORDS
    // A torn table can have more names than its directory. The core stops for that, but only when all of them have a place.
    const pages = pagesFor(Math.max(count, found), isAnew, most)
    if (pages > most || (admit && !admit(pages + AWAY_FIRST_PAGE))) return -Errno.NOMEM
    const first = this.take(pages)
    if (first < 0) return first
    this.fill(first, names)
    if (!this.core.awayThere(row, file, found)) this.core.giveAwayUp()
    return 0
  }
  /**
   * Since somebody has asked, it may have been removed, and then the words for its names are the pages of another file. Only this Worker
   * frees the row of a saved directory, so it needs no lock for a look.
   */
  private isDirectory(inode: number): boolean {
    const { w } = this.given
    const type = w[inode + InodeField.MODE]! >>> TYPE_SHIFT
    return type === FileType.DIR && w[inode + InodeField.VOLUME] === FIRST_VOLUME
  }
  /** Hash and cookie of each of its names that are only on the disk. Undefined when the disk doesn't have what its row says. */
  private namesOf(inode: number, file: number): Int32Array | undefined {
    const { w, index } = this.given
    const absent = w[inode + InodeField.ABSENT]
    if (absent === Absent.ALL) return hashesIn(index, file, w[inode + InodeField.COUNT]!)
    if (absent !== Absent.SOME) return new Int32Array(0)
    return this.namesIn(w[inode + InodeField.AWAY]!)
  }
  /** What is in a table, whatever its row counts. Only this Worker changes one, so it needs no lock to read it. */
  private namesIn(numbers: number): Int32Array {
    const { w } = this.given
    const pages = this.pagesAt(numbers)
    const names = new Int32Array(pages.length * PAGE_WORDS)
    let to = 0
    for (const page of pages)
      for (let place = page; place < page + PAGE_WORDS; place += AWAY_WORDS) {
        if (w[place + AWAY_COOKIE]! <= AWAY_EMPTY) continue
        names.set(w.subarray(place, place + AWAY_WORDS), to)
        to += AWAY_WORDS
      }
    return names.subarray(0, to)
  }
  /** Where the pages of a table begin, in its order. */
  private pagesAt(numbers: number): Int32Array {
    const { w, at } = this.given
    const from = at.page + numbers * PAGE_WORDS
    const first = from + AWAY_FIRST_PAGE
    return w
      .subarray(first, first + w[from + AWAY_PAGES]!)
      .map((page) => at.page + page * PAGE_WORDS)
  }

  /** Takes pages for a table. Answers the one that has the numbers of the others, or -errno. */
  private take(pages: number): number {
    for (let tries = 0; tries < ROOM_TRIES; tries++) {
      if (!this.cache.hasRoom(AWAY_FIRST_PAGE + pages + this.keptMissing)) break
      const first = this.core.expectAway(pages)
      if (first !== -Errno.NOSPC) return first
    }
    return -Errno.NOSPC
  }
  /** With the first table of all come the pages that are kept for answers. */
  private get keptMissing(): number {
    return this.given.w[Head.ANSWERS_KEPT] === 0 ? ANSWER_PAGES : 0
  }
  private fill(numbers: number, names: Int32Array): void {
    const { w } = this.given
    const pages = this.pagesAt(numbers)
    for (const page of pages) w.fill(AWAY_EMPTY, page, page + PAGE_WORDS)
    const mask = pages.length * AWAY_PLACES - 1
    const wordOf = (place: number): number =>
      pages[Math.floor(place / AWAY_PLACES)]! + (place % AWAY_PLACES) * AWAY_WORDS
    for (let from = 0; from < names.length; from += AWAY_WORDS) {
      const hash = names[from + AWAY_HASH]!
      let place = spread(hash) & mask
      while (w[wordOf(place) + AWAY_COOKIE] !== AWAY_EMPTY) place = (place + 1) & mask
      const to = wordOf(place)
      w[to + AWAY_HASH] = hash
      w[to + AWAY_COOKIE] = names[from + AWAY_COOKIE]!
    }
  }
}
/** A power of two. */
function pagesFor(names: number, isAnew: boolean, most: number): number {
  const least = powerFor(names / MOST_IN_PAGE)
  if (!isAnew || least >= most) return least
  return powerFor(names / FEW_IN_PAGE)
}
const powerFor = (pages: number): number => 2 ** Math.ceil(Math.log2(Math.max(pages, 1)))
