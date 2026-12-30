import { PAGE, PAGE_WORDS } from "../../kernel/tables/store.ts"
import { HandleLost } from "./disk-file.ts"
import type { SegmentLog } from "./segment-log.ts"
import { ASIDE, RESERVE, SEGMENT_BLOCKS, SegmentUse, type Space, writeAll } from "./space.ts"

/** Written and flushed at once. A save that comes meanwhile waits for no more than this. */
const PIECE = 64
/** The first words of the last block of a segment in which every block was written once. The number of the segment follows. */
const MARK = [0x1f7ad5ee, 0x5e6a51de] as const
const markOf = (segment: number): number => (segment + 1) * SEGMENT_BLOCKS - 1

/**
 * A file gets longer without taking any room on the device. On a device that is full, even the log's next block would be
 * refused, and no file could be deleted to make room. So some empty segments are written once, while nobody waits: then they
 * have a place on the device. So has the rest of the log's own segments. Other systems keep room for deletions too, as ZFS
 * does with its slop space and Btrfs with its global reserve.
 *
 * The last block of such a segment says so, for the next mount. It is there because a log fills its segment from the start,
 * and the next mount wants to know whether the rest of that has a place too. The mark is only a hint about room, and never
 * about what is saved. Where it is wrong, a full device refuses a write into those blocks, and they do not count any more.
 */
export class Aside {
  /** Nothing of it is given back any more. All was there once, or an earlier owner has left some, who may have had all of it. */
  private stays = false
  /** `look` has not come to this segment yet. */
  private unseen: number
  constructor(
    private readonly space: Space,
    private readonly log: SegmentLog,
    /** Nobody had this volume before, so there is nothing to look for. */
    isNew: boolean,
  ) {
    this.unseen = isNew ? Infinity : 0
  }

  get isDone(): boolean {
    return this.nextOfLog === undefined && this.hasSegments
  }
  /** The log goes on there, and nothing else can take its place. */
  private get nextOfLog(): number | undefined {
    return this.log.ahead.find((segment) => !this.space.marked.has(segment))
  }
  /** A long log gives its old segments back with the next tree. */
  private get hasSegments(): boolean {
    const { space } = this
    const count = Array.from(space.marked).filter((segment) => this.isEmpty(segment)).length
    return count + Math.max(0, space.logs - RESERVE) >= space.reserve + ASIDE
  }
  private isEmpty(segment: number): boolean {
    return this.space.useOf(segment) === SegmentUse.EMPTY
  }
  /** What comes next needs an empty segment that nothing was written to. */
  get needsRoom(): boolean {
    if (this.hasSegments) return false
    const empty = this.nextEmpty()
    return empty === undefined || !this.space.written.isWhole(empty)
  }

  /** One short piece of work. False when nothing was written. Throws `NotWritten`. */
  step(): boolean {
    const segment = this.next()
    if (segment === undefined) return false
    if (this.space.written.isWhole(segment)) this.mark(segment)
    else this.fill(segment)
    this.stays ||= this.isDone
    return true
  }
  /** The log's own come first. With little room on the device those save more deletions than any other. */
  private next(): number | undefined {
    return this.nextOfLog ?? (this.hasSegments ? undefined : this.nextEmpty())
  }
  /** An empty segment without a mark, and best one that needs nothing else. */
  private nextEmpty(): number | undefined {
    const { space } = this
    let hollow: number | undefined
    for (let segment = 0; segment < space.segments; segment++) {
      if (!this.isEmpty(segment) || space.marked.has(segment)) continue
      if (space.written.isWhole(segment)) return segment
      hollow ??= segment
    }
    return hollow
  }
  private mark(segment: number): void {
    const words = new Int32Array(PAGE_WORDS)
    words.set([...MARK, segment])
    writeAll(this.space.file, new Uint8Array(words.buffer), markOf(segment) * PAGE)
    this.space.marked.add(segment)
  }
  /** Write the next blocks of a segment that nothing was written to. */
  private fill(segment: number): void {
    const { space } = this
    const first = segment * SEGMENT_BLOCKS
    let from = first + this.savedIn(segment)
    while (space.written.has(from)) from++
    let to = from
    while (to < Math.min(from + PIECE, first + SEGMENT_BLOCKS) && !space.written.has(to)) to++
    // A refusal says nothing to programs, who may never need as much. The next save finds out by itself how the device is.
    writeAll(space.file, new Uint8Array((to - from) * PAGE), from * PAGE)
    space.wrote(first, to - first)
  }
  /**
   * So many blocks from the start of a segment hold what was saved. Only the log knows that. `written` is about room, and a
   * write that the device refuses changes it, so it never says where zeros may go.
   */
  private savedIn(segment: number): number {
    const { place } = this.log
    return segment === place.segment ? place.at / PAGE : 0
  }

  /**
   * The device has no room for all of it. Then programs get what there is at the end of the file, as if nothing had been set
   * aside. True when it was given back. Else it stays, because the device may be full by now, and this is what it was for.
   */
  giveBack(): boolean {
    if (this.stays) return false
    this.space.giveBack()
    return true
  }

  /**
   * See what earlier owners have set aside. Before the first contents take any room, because others use all of it that nobody knows
   * of. That is one short read for each segment whose last block is free. An owner does it once. When the file ends meanwhile, it goes
   * on from there, or a file that ends again and again would never get past this.
   */
  look(): void {
    for (; this.unseen < this.space.segments; this.unseen++) this.lookAt(this.unseen)
    this.unseen = Infinity
  }
  private lookAt(segment: number): void {
    if (!this.space.isUsed(markOf(segment)) && this.isMarked(segment)) this.found(segment)
  }
  private found(segment: number): void {
    this.space.wrote(segment * SEGMENT_BLOCKS, SEGMENT_BLOCKS)
    this.space.marked.add(segment)
    this.stays = true
  }
  private isMarked(segment: number): boolean {
    const words = new Int32Array(PAGE_WORDS)
    try {
      this.space.file.read(new Uint8Array(words.buffer), { at: markOf(segment) * PAGE })
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
    return words[0] === MARK[0] && words[1] === MARK[1] && words[2] === segment
  }
}
