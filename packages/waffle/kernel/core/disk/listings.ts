/**
 * What a listing shows of a directory with a table, with the core in Rust. Most of its names are only on the disk, so this Worker goes
 * through those that the tree has. The core says which of them still count, and what has changed since the last save. Nothing comes into
 * memory for that but the answer, see `answers.rs`.
 */
import { HandleLost } from "../../../store/disk/disk-file.ts"
import type { Given, Listings, PageCache } from "../../../store/disk/helpers.ts"
import { linksBehind, type SavedLink } from "../../../store/disk/saved-names.ts"
import { Errno, FileType } from "../../tables/files.ts"
import { hashOf } from "../../tables/name-hash.ts"
import { ANSWER_PAGES, fileAt, LONGEST_NAME } from "../../tables/store.ts"
import { AREA, DIRENT, LISTED_NAME } from "../area.ts"
import { ListedAs } from "../shared-numbers.ts"
import type { DiskCore, Listing, NameSeen } from "./disk.ts"

/** How much is done while this Worker has the lock. A test with few names has smaller numbers. */
export interface ListingLimits {
  /** So many names are looked at before others get it. */
  readonly looks: number
}
export const LISTING_LIMITS: ListingLimits = { looks: 256 }

/** Before the first name that is in memory. */
const NONE: NameSeen = { entry: 0, cookie: 0 }
/** An answer ends once it has more than one call can read. So whoever reads it need not ask for the entry that is cut. */
const ENOUGH = AREA.STAGE_BYTES

export class ListingsInRust implements Listings {
  /** The entries so far, and how many bytes they are. */
  private readonly entries = new Uint8Array(ENOUGH + DIRENT.NAME + LONGEST_NAME)
  private readonly view = new DataView(this.entries.buffer)
  private filled = 0
  constructor(
    private readonly core: DiskCore,
    private readonly given: Pick<Given, "w" | "at" | "index">,
    private readonly cache: Pick<PageCache, "hasRoom">,
    private readonly limits: ListingLimits,
  ) {}

  answer(load: number, row: number, cookie: number): number {
    const { w, at } = this.given
    const listing = { load, row, file: fileAt(w, at, row), cookie }
    this.filled = 0
    try {
      // Without a table all of it is in memory by now, or nothing is. Whoever has asked finds that out when it looks again.
      if (!this.compose(listing)) return 0
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return -Errno.IO
    }
    return this.put(load)
  }

  /** What the tree has of it, and behind that the names that it lacks. False when the directory has no table any more. */
  private compose({ cookie, ...listing }: Listing): boolean {
    const { looks } = this.limits
    for (let last = cookie; ;) {
      const links = linksBehind(this.given.index, listing.file, last, looks)
      if (!this.addSaved(listing, links)) return false
      if (this.filled > ENOUGH) return true
      last = links.at(-1)?.cookie ?? last
      if (links.length < looks) {
        this.addNew({ ...listing, cookie: last })
        return true
      }
    }
  }
  private addSaved(
    { row, file }: Pick<Listing, "row" | "file">,
    links: readonly SavedLink[],
  ): boolean {
    const names = links.map(({ name, length, cookie }) => ({ hash: hashOf(name, length), cookie }))
    if (!this.core.whichAreListed(row, file, names)) return false
    const { stage } = this.core
    for (const [i, link] of links.entries()) {
      if (this.filled > ENOUGH) return true
      const at = i * LISTED_NAME.WORDS
      const shown = stage[at + LISTED_NAME.FILE]!
      if (shown === ListedAs.SAVED) this.add(link, link.file, shownType(link.type))
      else if (shown !== ListedAs.LEFT_OUT) this.add(link, shown, stage[at + LISTED_NAME.TYPE]!)
    }
    return true
  }
  private add({ cookie, name, length }: SavedLink, file: number, type: number): void {
    const { view, entries, filled } = this
    view.setBigUint64(filled + DIRENT.GO_ON, BigInt(cookie), true)
    view.setBigUint64(filled + DIRENT.FILE, BigInt(file), true)
    view.setUint32(filled + DIRENT.NAME_BYTES, length, true)
    view.setUint32(filled + DIRENT.TYPE, type, true)
    entries.set(new Uint8Array(name.buffer, name.byteOffset, length), filled + DIRENT.NAME)
    this.filled += DIRENT.NAME + length
  }
  /** A new name is always behind all others. So behind the last one that the tree has come those that are only in memory. */
  private addNew({ cookie, ...listing }: Omit<Listing, "load">): void {
    for (let seen = NONE, behind = cookie; this.filled <= ENOUGH;) {
      const limits = { room: ENOUGH - this.filled, most: this.limits.looks }
      const part = this.core.namesBehind({ ...listing, cookie: behind }, seen, limits)
      this.entries.set(part.entries, this.filled)
      this.filled += part.entries.length
      if (part.isOver) return
      seen = part.last
      // When that one is gone by the next look, all before it are looked at again.
      behind = Math.max(behind, seen.cookie)
    }
  }

  /** What was given for an earlier question of the same row goes first. */
  private put(load: number): number {
    const entries = this.entries.subarray(0, this.filled)
    this.core.takeAnswersBack()
    if (this.core.putAnswer(load, entries)) return 0
    const isThere = this.cache.hasRoom(ANSWER_PAGES) && this.core.putAnswer(load, entries)
    return isThere ? 0 : -Errno.NOSPC
  }
}
/** Preview 1 has no number for a FIFO. */
const shownType = (type: number): number => (type === FileType.FIFO ? FileType.UNKNOWN : type)
