import { PAGE, PAGE_WORDS } from "../../kernel/core.ts"
import { HandleLost } from "./disk-file.ts"
import { ASIDE, RESERVE, SEGMENT_BLOCKS, SegmentUse, type Space, writeAll } from "./space.ts"

/** Written and flushed at once. A save that comes meanwhile waits for no more than this. */
const PIECE = 64
/** Segments that are looked at in one step. */
const LOOKS = 64
/** The first words of an empty segment of which every block was written once. The number of the segment follows. */
const MARK = [0x1f7ad5ee, 0x5e6a51de] as const

/**
 * A file gets longer without taking any room on the device. On a device that is full, even the log's next block would be
 * refused, and no file could be deleted to make room. So some empty segments are written once, while nobody waits: then they
 * have a place on the device. Other systems keep room for deletions too, as ZFS does with its slop space and Btrfs with its
 * global reserve.
 *
 * The first block of such a segment says so, for the next mount. That is only a hint about room, and never about what is
 * saved. Where it is wrong, a full device refuses a write, as it would without it.
 */
export class Aside {
  /** Segments below this one were looked at. */
  private looked = 0
  /** All of it was there at some time since this volume was opened. */
  private wasDone = false
  constructor(private readonly space: Space) {}

  get isDone(): boolean {
    return this.hasSegments && this.hollowLog === undefined
  }
  /** A long log gives its old segments back with the next tree. */
  private get hasSegments(): boolean {
    const { marked, logs, reserve } = this.space
    return marked.size + Math.max(0, logs - RESERVE) >= reserve + ASIDE
  }
  /** The log goes on there, and nothing else can take its place. */
  private get hollowLog(): number | undefined {
    const { space } = this
    for (let segment = 0; segment < space.segments; segment++)
      if (space.useOf(segment) === SegmentUse.LOG && !space.written.isWhole(segment)) return segment
    return undefined
  }
  /** What is left to do needs an empty segment that nothing was written to. */
  get needsRoom(): boolean {
    if (this.hasSegments || this.looked < this.space.segments) return false
    const empty = this.nextEmpty()
    return empty === undefined || !this.space.written.isWhole(empty)
  }

  /** One short piece of work. False when nothing was written. Throws `NotWritten`. */
  step(): boolean {
    if (this.look(LOOKS)) return false
    const segment = this.hasSegments ? this.hollowLog : this.nextEmpty()
    if (segment === undefined) return false
    if (this.space.written.isWhole(segment)) this.mark(segment)
    else this.fill(segment)
    this.wasDone ||= this.isDone
    return true
  }
  /** An empty segment without a mark, and best one that needs nothing else. */
  private nextEmpty(): number | undefined {
    const { space } = this
    let hollow: number | undefined
    for (let segment = 0; segment < space.segments; segment++) {
      if (space.useOf(segment) !== SegmentUse.EMPTY || space.marked.has(segment)) continue
      if (space.written.isWhole(segment)) return segment
      hollow ??= segment
    }
    return hollow
  }
  private mark(segment: number): void {
    const words = new Int32Array(PAGE_WORDS)
    words.set([...MARK, segment])
    writeAll(this.space.file, new Uint8Array(words.buffer), segment * SEGMENT_BLOCKS * PAGE)
    this.space.marked.add(segment)
  }
  /** Write the next blocks of a segment that nothing was written to. */
  private fill(segment: number): void {
    const { space } = this
    const first = segment * SEGMENT_BLOCKS
    let from = first
    while (space.written.has(from)) from++
    let to = from
    while (to < Math.min(from + PIECE, first + SEGMENT_BLOCKS) && !space.written.has(to)) to++
    writeAll(space.file, new Uint8Array((to - from) * PAGE), from * PAGE)
    space.wrote(from, to - from)
  }

  /**
   * The device has no room for all of it. Then programs get what there is at the end of the file, as if nothing had been set
   * aside. Once all of it was there it stays, because the device may be full by now, and this is what it was for. True when
   * it was given back.
   */
  giveBack(): boolean {
    if (this.wasDone) return false
    this.space.giveBack()
    return true
  }

  /** See what earlier owners have set aside, in up to `most` segments. False when all were looked at before. */
  look(most: number): boolean {
    const { space } = this
    const from = this.looked
    for (let left = most; left > 0 && this.looked < space.segments; this.looked++) {
      if (space.useOf(this.looked) !== SegmentUse.EMPTY) continue
      left--
      if (!this.isMarked(this.looked)) continue
      space.wrote(this.looked * SEGMENT_BLOCKS, SEGMENT_BLOCKS)
      space.marked.add(this.looked)
    }
    this.wasDone ||= this.looked === space.segments && this.isDone
    return this.looked > from
  }
  private isMarked(segment: number): boolean {
    const words = new Int32Array(PAGE_WORDS)
    try {
      this.space.file.read(new Uint8Array(words.buffer), { at: segment * SEGMENT_BLOCKS * PAGE })
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return false
    }
    return words[0] === MARK[0] && words[1] === MARK[1] && words[2] === segment
  }
}
