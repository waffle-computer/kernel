import { sizeReserve, type ReserveSize } from "../../../../vfs/diskfs/reserve-file.js"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.js"
import { BLOCK_SIZE } from "../../../../vfs/types.js"

/**
 * The quota of a site, in blocks. Like a browser, it counts the length each extent file reached, the
 * reserve at its full length, and whatever else the site stores.
 */
export class SiteRoom {
  private readonly lengths = new Map<number, number>()
  private reserved = 0
  private elsewhere = 0

  constructor(private readonly blocks: number) {}

  /** The same files for the next mount. */
  static copyOf(other: SiteRoom): SiteRoom {
    const copy = new SiteRoom(other.blocks)
    for (const [extent, length] of other.lengths) copy.lengths.set(extent, length)
    copy.reserved = other.reserved
    copy.elsewhere = other.elsewhere
    return copy
  }

  /** How many blocks the volume holds back. */
  get heldBack(): number {
    return this.reserved
  }

  lengthsOf(extents: readonly number[]): readonly number[] {
    return extents.map((extent) => this.lengths.get(extent) ?? 0)
  }

  /** The rest of the site stores `blocks`, or as much of that as fits. */
  storeElsewhere(blocks: number): void {
    this.elsewhere = Math.min(blocks, this.elsewhere + this.free)
  }

  /** The rest of the site stores or deletes so much that `blocks` are left, if it can. */
  leave(blocks: number): void {
    this.elsewhere = Math.max(0, this.elsewhere + this.free - blocks)
  }

  /** Make the file of `extent` at least `length` blocks long. */
  reach(extent: number, length: number): void {
    const before = this.lengths.get(extent) ?? 0
    if (length <= before) return
    this.take(length - before)
    this.lengths.set(extent, length)
  }

  truncate(extent: number, length: number): void {
    this.lengths.set(extent, Math.min(length, this.lengths.get(extent) ?? 0))
  }

  remove(extent: number): void {
    this.lengths.delete(extent)
  }

  /** Answers bytes, as the shipped disk does. */
  holdReserve(size: ReserveSize | undefined): number {
    return sizeReserve(this.reserved * BLOCK_SIZE, size, (bytes) => {
      const blocks = bytes / BLOCK_SIZE
      this.take(blocks - this.reserved)
      this.reserved = blocks
    })
  }

  private get free(): number {
    let used = this.reserved + this.elsewhere
    for (const length of this.lengths.values()) used += length
    return Math.max(0, this.blocks - used)
  }

  private take(blocks: number): void {
    if (blocks > this.free) throw new VfsErrnoError(Errno.ENOSPC, "The site's quota is used up")
  }
}
