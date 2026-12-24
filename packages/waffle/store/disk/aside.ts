import { PAGE, PAGE_WORDS } from "../../kernel/core.ts"
import { HandleLost } from "./disk-file.ts"
import { ASIDE, SEGMENT_BLOCKS, SegmentUse, type Space, writeAll } from "./space.ts"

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
  constructor(private readonly space: Space) {}

  get isDone(): boolean {
    return this.space.marked.size >= this.space.reserve + ASIDE && this.hollowLog === undefined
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
    if (this.hollowLog !== undefined || this.looked < this.space.segments) return false
    const next = this.next()
    return next === undefined || !this.space.written.isWhole(next)
  }

  /** One short piece of work. False when nothing was written. Throws `NotWritten`. */
  step(): boolean {
    const { space } = this
    const log = this.hollowLog
    if (log !== undefined) return this.fill(log)
    if (this.look(LOOKS)) return false
    const segment = this.next()
    if (segment === undefined) return false
    if (!space.written.isWhole(segment)) return this.fill(segment)
    const words = new Int32Array(PAGE_WORDS)
    words.set([...MARK, segment])
    writeAll(space.file, new Uint8Array(words.buffer), segment * SEGMENT_BLOCKS * PAGE)
    space.marked.add(segment)
    return true
  }
  /** An empty segment without a mark, and best one that needs nothing else. */
  private next(): number | undefined {
    const { space } = this
    let hollow: number | undefined
    for (let segment = 0; segment < space.segments; segment++) {
      if (space.useOf(segment) !== SegmentUse.EMPTY || space.marked.has(segment)) continue
      if (space.written.isWhole(segment)) return segment
      hollow ??= segment
    }
    return hollow
  }
  /** Write the next blocks of a segment that nothing was written to. */
  private fill(segment: number): true {
    const { space } = this
    const first = segment * SEGMENT_BLOCKS
    let from = first
    while (space.written.has(from)) from++
    let to = from
    while (to < Math.min(from + PIECE, first + SEGMENT_BLOCKS) && !space.written.has(to)) to++
    writeAll(space.file, new Uint8Array((to - from) * PAGE), from * PAGE)
    space.wrote(from, to - from)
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
