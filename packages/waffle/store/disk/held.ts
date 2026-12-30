import { PAGE } from "../../kernel/tables/store.ts"
import { APART, isThereFrom } from "./flushes.ts"
import { SEGMENT_BLOCKS, type Space } from "./space.ts"

/**
 * Blocks that the last commits gave up. When the last few flushes are missing, a mount goes back to a commit that still
 * names them. So they count as in use until as many flushes more have returned as can be missing, like the older root
 * record and what it leads to.
 */
export class Held {
  /** Oldest first. Each is free again once `from` flushes have returned. */
  private lists: { blocks: readonly number[]; readonly from: number }[] = []
  private flushes = 0
  count = 0
  /** `apart`: so many of the last flushes can be missing after a power cut. */
  constructor(
    private readonly space: Space,
    private readonly apart = APART,
  ) {}

  /** The next flush saves the commit that gave these up. */
  add(blocks: readonly number[]): void {
    if (blocks.length === 0) return
    this.lists.push({ blocks, from: isThereFrom(this.flushes + 1, this.apart) })
    this.count += blocks.length
  }

  /** A flush has returned. True when something came free. */
  flushed(): boolean {
    this.flushes++
    const kept = this.lists.findIndex(({ from }) => from > this.flushes)
    return this.release(kept < 0 ? this.lists.length : kept)
  }
  /** The first `lists` lists are free. */
  private release(lists: number): boolean {
    for (const { blocks } of this.lists.splice(0, lists)) {
      for (const block of blocks) this.space.release(block)
      this.count -= blocks.length
    }
    return lists > 0
  }

  /**
   * A mount finds these blocks in a later commit. Whoever wrote that had waited long enough for them, and so for all that
   * was given up before them too.
   */
  takenAgain(block: number, count: number): void {
    for (let i = block; i < block + count; i++) {
      if (this.space.isUsed(i))
        this.release(this.lists.findIndex(({ blocks }) => blocks.includes(i)) + 1)
    }
  }
  /**
   * The same for the segments of a log. This mount has counted a flush for each commit, but whoever wrote them may have had
   * more: for a new tree, on a full disk, and each time the file was open again.
   */
  takenByLog(segments: Iterable<number>): void {
    for (const segment of segments) this.takenAgain(segment * SEGMENT_BLOCKS, SEGMENT_BLOCKS)
  }
  /** After a mount: the file was made shorter, so what lay behind its end was free already. */
  fit(): void {
    const end = Math.floor(this.space.file.getSize() / PAGE)
    for (const list of this.lists) {
      for (const block of list.blocks) if (block >= end) this.space.release(block)
      const left = list.blocks.filter((block) => block < end)
      this.count -= list.blocks.length - left.length
      list.blocks = left
    }
  }

  /** All of them. */
  get blocks(): number[] {
    return this.lists.flatMap(({ blocks }) => blocks)
  }
}
