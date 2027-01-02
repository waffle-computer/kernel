import { Errno } from "../../kernel/tables/files.ts"
import { PAGE } from "../../kernel/tables/store.ts"
import { BlockSet } from "./block-set.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"

export const SEGMENT_BLOCKS = 256
export const SEGMENT = SEGMENT_BLOCKS * PAGE
/** Blocks 0 and 1 hold the root record, in turns. */
export const ROOT_BLOCKS = 2
/** Words with a bit for each block of a segment. */
export const BIT_WORDS = SEGMENT_BLOCKS / 32
/** A segment with this many free blocks is filled up before an empty one is started. */
const WORTH_FILLING = 64
/** 4 GiB, as long as the browser has not said how much it gives this site. */
const MOST_UNKNOWN = 4096
/** So that the number of a block, or of a page, still fits into a word. */
const MOST_SEGMENTS = Math.floor(0x7fffffff / SEGMENT_BLOCKS)
/** Runs shorter than this are only taken when the file cannot grow, or when no more is wanted. */
const SHORT_RUN = 8
/** The next save finds this many empty segments beside those for its contents: what it begins, and one for the log. */
const SPARE = 2
/** The file grows by this many more than it has to, so that few saves have to wait for that. */
const AHEAD = 4
/** Empty segments that contents may not take: only a whole one can take more log, and without that no file can be deleted. */
export const RESERVE = 2
/**
 * So many more are set aside for a device that is full, see `Aside`. That is as much as the pages in memory usually are. So
 * when all of them have changed, they can still be saved, and a deletion with them.
 */
export const ASIDE = 16
/** An empty segment that lacks one block is for contents on a full device. Once all of it was written, it belongs to the reserve. */
const NOT_WHOLE = 1
/** A log is in one segment and has the next one already. As long as it does not, contents may not take that one either. */
const FOR_LOG = 2 + RESERVE

export const SegmentUse = { EMPTY: 0, CONTENTS: 1, LOG: 2 } as const
export type SegmentUse = (typeof SegmentUse)[keyof typeof SegmentUse]

/** The disk did not take a write. Nothing that was saved has changed, so the commit can be tried again. */
export class NotWritten extends Error {
  constructor(
    readonly errno: number,
    cause: unknown,
  ) {
    super(`the disk took no more: ${String(cause)}`)
  }
}
/** The quota is used up, or the disk is full. For the second, Firefox throws an error of its own kind. */
const FULL_NAMES = ["QuotaExceededError", "NS_ERROR_FILE_NO_DEVICE_SPACE"]
const isFull = (error: unknown): boolean =>
  FULL_NAMES.includes(String((error as { name?: string } | undefined)?.name))
const segmentOf = (block: number): number => Math.floor(block / SEGMENT_BLOCKS)
/** An open file that has ended is no answer of the disk. */
const notWritten = (error: unknown): unknown =>
  error instanceof HandleLost
    ? error
    : new NotWritten(isFull(error) ? Errno.NOSPC : Errno.IO, error)

/**
 * What is said to be in use, or free, is not. A mount can find that in a map and a log that do not belong together. After
 * that it is a mistake in this code.
 */
export class Misfit extends Error {}

export interface Run {
  readonly block: number
  readonly count: number
}

/**
 * Which blocks of the volume's one file are in use. Kept in the disk Worker's own memory. A mount has it from the map
 * that the root record names, and from the log since. The file grows by whole segments of 1 MiB, before anything is
 * written to them, so that a full disk shows itself here.
 */
export class Space {
  private readonly used = new BlockSet(SEGMENT_BLOCKS)
  private uses = new Uint8Array(0)
  segments = 0
  empty = 0
  /** Segments that hold logs. */
  logs = 0
  /** Segments that the file could have, as the browser said last, or as its answers to a larger file show. */
  most = MOST_UNKNOWN
  /** The file has grown after it could not, so `most` says too little until the browser is asked again. */
  isMostOutdated = false
  private mustFit = false
  /** The file could not grow when it was last asked to. */
  private isAtLimit = false
  /** Where the last run ended. The next one is looked for from here on. */
  hand = ROOT_BLOCKS
  /** Blocks in use for anything but logs. */
  contents = 0
  /** Pages that files have since this was opened. The volume's own lists, which take blocks too, are not among them. */
  files = 0
  /** Blocks that were freed since the tree that is being written began. Not for that tree, see `Checkpoint`. */
  private readonly late = new BlockSet(SEGMENT_BLOCKS)
  private isTreeOnItsWay = false
  /** Blocks that were written once, as far as this mount knows. Those have a place on the device, however full it is. */
  readonly written = new BlockSet(SEGMENT_BLOCKS)
  /** Empty segments of which every block was. */
  private whole = 0
  /** Segments that say so in their last block, see `Aside`. */
  readonly marked = new Set<number>()
  /**
   * Why the device has refused a write where the file had nothing yet: it lets a file get longer than it has room for. Until it
   * takes such a write, only blocks count that were written before.
   */
  private refusal = 0
  /** It has refused something in this save already. One question for each save is enough. */
  private wasRefused = false
  /** A refusal in this save has shown where the device has no room. So the next try can go another way. */
  hasLearned = false
  /** Blocks that a commit after a gap has too. Whoever gives one up first leaves it to the other. */
  private readonly shared = new Set<number>()
  /**
   * Many short runs cost little more than a long one, but each segment with anything in it takes memory. So contents begin one only
   * when no other has a free block. Else many files that go would leave far more memory in use than there may be contents.
   */
  readonly isInMemory: boolean
  /** At first, a run has to have so many blocks, and is not looked for in segments with more in use than `fullest`. */
  private readonly shortRun: number
  private readonly fullest: number

  constructor(
    readonly file: DiskFile,
    /** With more pages than this, files get no more, whatever the length of the file. Only a file in memory has one. */
    readonly limit = Infinity,
  ) {
    this.isInMemory = limit < Infinity
    // No browser says beforehand how much memory it has.
    if (this.isInMemory) this.most = MOST_SEGMENTS
    this.shortRun = this.isInMemory ? 1 : SHORT_RUN
    this.fullest = SEGMENT_BLOCKS - (this.isInMemory ? 1 : WORTH_FILLING)
    this.resize(Math.floor(file.getSize() / SEGMENT))
    if (this.segments === 0) this.grow()
    this.mark(0, ROOT_BLOCKS)
  }

  /** Each save says whether it has to do with the file as long as it is. */
  beginSave(mustFit: boolean): void {
    this.mustFit = mustFit
    this.wasRefused = false
    this.hasLearned = false
  }
  /** False while nobody can wait until the file has grown. Then it grows only for what has no other place. */
  get mayGrow(): boolean {
    return !this.mustFit
  }

  private resize(segments: number): void {
    for (const blocks of [this.used, this.late, this.written]) blocks.reach(segments)
    if (segments > this.uses.length) {
      const { uses } = this
      this.uses = new Uint8Array(Math.max(segments, uses.length * 2, 16))
      this.uses.set(uses)
    }
    for (let end = segments; end < this.segments; end++) {
      if (this.written.isWhole(end)) this.whole--
      this.marked.delete(end)
    }
    this.written.cut(segments)
    this.empty += segments - this.segments
    this.segments = segments
    this.most = Math.max(this.most, segments)
  }
  useOf(segment: number): SegmentUse {
    return this.uses[segment] as SegmentUse
  }
  private setUse(segment: number, use: SegmentUse): void {
    const isWhole = this.written.isWhole(segment) ? 1 : 0
    if (this.useOf(segment) === SegmentUse.EMPTY) {
      this.empty--
      this.whole -= isWhole
    }
    this.uses[segment] = use
    if (use !== SegmentUse.EMPTY) return
    this.empty++
    this.whole += isWhole
    this.file.vacate?.(segment * SEGMENT)
  }
  /** The browser gives this site so many bytes more. */
  learnMost(bytesLeft: number): void {
    this.most = Math.min(this.segments + Math.floor(bytesLeft / SEGMENT), MOST_SEGMENTS)
  }

  /**
   * After a mount: the file may be shorter than what was in use when the map was written, or than the log says. It may also have
   * been shorter for a while. Then what was given up since is there again, but has no place on the device any more. So only what
   * is still in use counts as written, and nothing of that which is only `kept`.
   */
  fit(kept: readonly number[]): void {
    const segments = Math.floor(this.file.getSize() / SEGMENT)
    let end = this.segments
    while (end > segments && this.useOf(end - 1) === SegmentUse.EMPTY) end--
    this.resize(end)
    this.written.addAll(this.used, end)
    for (const block of kept) this.written.delete(block)
  }

  /** Make the file as long as what it has to hold. */
  coverFile(): void {
    if (this.file.getSize() >= this.segments * SEGMENT) return
    this.setSize(this.segments)
  }

  /** The number of the new segment. */
  private grow(): number {
    this.setSize(this.segments + 1)
    this.resize(this.segments + 1)
    return this.segments - 1
  }
  private setSize(segments: number): void {
    try {
      this.file.truncate(segments * SEGMENT)
      this.isMostOutdated ||= this.isAtLimit
      this.isAtLimit = false
    } catch (error) {
      this.isAtLimit = true
      if (isFull(error)) this.most = this.segments
      throw notWritten(error)
    }
  }

  /** The device has no room for a block where the file had nothing yet. */
  get isDeviceFull(): boolean {
    return this.refusal !== 0
  }
  /** The next write there shows how it is now. */
  forgetRefusal(): void {
    this.refusal = 0
  }
  /** Is there room on the device again? One write where nothing was yet shows it. */
  private probe(): void {
    if (this.wasRefused) throw new NotWritten(this.refusal, "the device is full")
    this.fill(ROOT_BLOCKS, 1)
  }
  /**
   * So many blocks for contents have a place on the device for certain. Those that are missing get one now, and no others. False
   * when the device refuses that. Then it is full, and from here on everybody goes by what was written before.
   */
  secure(blocks: number): boolean {
    try {
      for (let from = ROOT_BLOCKS; !this.isDeviceFull && this.certain < blocks;)
        from = this.fill(from, blocks - this.certain, NOT_WHOLE)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
    }
    return this.isSecure(blocks)
  }
  isSecure(blocks: number): boolean {
    return this.certain >= blocks
  }
  /**
   * Write up to `most` blocks next to each other where the file has nothing yet, the first ones from there on. Returns their end.
   * An empty segment is left with `spared` blocks that have no place.
   */
  private fill(from: number, most: number, spared = 0): number {
    let block = from
    while (block < this.segments * SEGMENT_BLOCKS && !this.canFill(block, spared)) block++
    if (block === this.segments * SEGMENT_BLOCKS) this.grow()
    const segment = segmentOf(block)
    const last = Math.min(
      block + Math.min(most, this.lacking(segment) - spared),
      (segment + 1) * SEGMENT_BLOCKS,
    )
    let end = block + 1
    while (end < last && this.isHollow(end)) end++
    this.write(new Uint8Array((end - block) * PAGE), block)
    return end
  }
  /** So many blocks an empty segment lacks until all of it was written. No others are counted that way. */
  private lacking(segment: number): number {
    if (this.useOf(segment) !== SegmentUse.EMPTY) return Infinity
    return SEGMENT_BLOCKS - this.written.countIn(segment)
  }
  private canFill(block: number, spared: number): boolean {
    return this.isHollow(block) && this.lacking(segmentOf(block)) > spared
  }
  private isHollow(block: number): boolean {
    const isLog = this.useOf(segmentOf(block)) === SegmentUse.LOG
    return !isLog && !this.isUsed(block) && !this.written.has(block)
  }

  /** Free blocks that were written once. */
  private get writtenFree(): number {
    let count = 0
    for (let segment = 0; segment < this.segments; segment++)
      if (this.useOf(segment) !== SegmentUse.LOG)
        count += this.written.countWithout(this.used, segment)
    return count
  }
  /** Those of them that contents may take. A full device has room for them, unless it has lost what was written there. */
  get certain(): number {
    return this.writtenFree - Math.min(this.whole, this.reserve) * SEGMENT_BLOCKS
  }
  /** All of the reserve was written once. */
  get isReserveWritten(): boolean {
    return this.whole >= this.reserve
  }
  /** Empty segments that can be taken now. */
  private get emptyNow(): number {
    return this.isDeviceFull ? this.whole : this.empty
  }

  /** Files have so many pages more, or fewer. */
  countFiles(change: number): void {
    this.files += change
  }

  /** Blocks that contents can still get without the file growing. */
  get free(): number {
    if (this.isDeviceFull) return this.certain
    const inUse = this.segments - this.empty - this.logs
    return (inUse + Math.max(0, this.empty - this.reserve)) * SEGMENT_BLOCKS - this.contents
  }

  /** Blocks that nothing uses, also those that the file does not have yet. */
  get unused(): number {
    if (this.isDeviceFull) return this.writtenFree
    return (this.most - this.logs) * SEGMENT_BLOCKS - this.contents
  }

  get reserve(): number {
    return Math.max(RESERVE, FOR_LOG - this.logs)
  }
  /** The log could soon need an empty segment that is not there. */
  get isShortOfSegments(): boolean {
    return this.emptyNow < this.reserve
  }
  /** Have `blocks` free ones and the whole reserve, if the file may grow. 0, or the errno that kept it from growing. */
  ensure(blocks: number, more = 0): number {
    if (this.files > this.limit) return Errno.NOSPC
    try {
      if (this.isDeviceFull && !this.hasRoom(blocks, more)) this.probe()
      while (!this.hasRoom(blocks, more)) this.grow()
      return 0
    } catch (error) {
      if (error instanceof NotWritten) return error.errno
      throw error
    }
  }
  /** The same, as it is now. `more`: so many empty segments beside all that. */
  hasRoom(blocks: number, more = 0): boolean {
    return this.free >= blocks + more * SEGMENT_BLOCKS && this.emptyNow >= this.reserve + more
  }
  /** `written` blocks can be written and `blocks` more promised, and the file stays as long as it is, also when the free ones are far apart. */
  isEnough(blocks: number, written: number): boolean {
    return this.hasRoom(blocks, SPARE + Math.ceil(written / SEGMENT_BLOCKS))
  }
  /** The same without what is set aside. */
  isAhead(blocks: number, written: number): boolean {
    return this.hasRoom(blocks, this.besideAside(written))
  }
  /** Grow until that is so, and for some time after. 0, or the errno that kept the file from growing. */
  growAhead(blocks: number, written: number): number {
    return this.ensure(blocks, this.besideAside(written) + AHEAD)
  }
  /** Empty segments that have to be there for `written` blocks when those set aside stay as they are. */
  private besideAside(written: number): number {
    const aside = Math.min(ASIDE, Math.max(0, this.whole - this.reserve))
    return SPARE + Math.ceil(written / SEGMENT_BLOCKS) + aside
  }
  /** All that is to be set aside can be, and saves still find `blocks` free ones and what they need beside those. */
  hasRoomAside(blocks: number): boolean {
    return this.hasRoom(blocks, SPARE + ASIDE)
  }
  /** Make the file longer for that, all at once or not at all. If the browser refuses, a smaller piece may still do for a save. */
  growForAside(blocks: number): void {
    const more = SPARE + AHEAD + ASIDE
    const lacking = Math.ceil((blocks + more * SEGMENT_BLOCKS - this.free) / SEGMENT_BLOCKS)
    const segments = this.segments + Math.max(0, lacking, this.reserve + more - this.empty)
    try {
      this.file.truncate(segments * SEGMENT)
    } catch (error) {
      throw notWritten(error)
    }
    this.resize(segments)
  }

  isUsed(block: number): boolean {
    return this.used.has(block)
  }

  /** `count` blocks that a mount found in the log are in use, in whatever segments they are. */
  markRun(block: number, count: number): void {
    for (let done = 0; done < count;) {
      const n = Math.min(count - done, SEGMENT_BLOCKS - ((block + done) % SEGMENT_BLOCKS))
      this.cover(segmentOf(block + done))
      this.mark(block + done, n)
      done += n
    }
  }
  /** From the map: all blocks of a segment at once. */
  markSegment(segment: number, bits: Int32Array): void {
    if (bits.every((word) => word === 0)) return
    this.cover(segment)
    const before = this.used.countIn(segment)
    this.used.addBits(segment, bits)
    this.contents += this.used.countIn(segment) - before
    if (this.useOf(segment) === SegmentUse.EMPTY) this.setUse(segment, SegmentUse.CONTENTS)
  }
  private cover(segment: number): void {
    if (segment >= this.segments) this.resize(segment + 1)
  }

  /**
   * Keep a block that a commit after a gap names, also when something else has it: what that wrote there is gone, or never
   * arrived. False when it is not kept.
   */
  keep(block: number): boolean {
    const segment = segmentOf(block)
    if ((block + 1) * PAGE > this.file.getSize()) return false
    this.cover(segment)
    if (this.useOf(segment) === SegmentUse.LOG) return false
    if (this.isUsed(block)) this.shared.add(block)
    else this.mark(block, 1)
    return true
  }
  isShared(block: number): boolean {
    return this.shared.has(block)
  }
  /** The same for a segment of their log. */
  keepLog(segment: number): boolean {
    this.cover(segment)
    if (this.useOf(segment) !== SegmentUse.EMPTY) return false
    this.markLog(segment)
    return true
  }

  /** The bits of every segment that has no log, as they are now. */
  picture(): Int32Array {
    return this.used.picture(this.segments)
  }

  /** `count` blocks of one segment are in use for contents. */
  mark(block: number, count: number): void {
    const segment = segmentOf(block)
    if (segment >= this.segments || this.useOf(segment) === SegmentUse.LOG)
      throw new Misfit(`block ${block} is not one for contents`)
    if (this.useOf(segment) === SegmentUse.EMPTY) this.setUse(segment, SegmentUse.CONTENTS)
    for (let i = block; i < block + count; i++)
      if (!this.used.add(i)) throw new Misfit(`block ${i} is used twice`)
    this.contents += count
  }

  release(block: number): void {
    if (this.shared.delete(block)) return
    const segment = segmentOf(block)
    if (block < ROOT_BLOCKS || !this.used.delete(block))
      throw new Misfit(`block ${block} was not in use`)
    if (this.isTreeOnItsWay) this.late.add(block)
    this.contents--
    if (this.used.countIn(segment) === 0) this.setUse(segment, SegmentUse.EMPTY)
  }

  /** From now on, note which blocks are freed. */
  beginTree(): void {
    this.late.cut()
    this.isTreeOnItsWay = true
  }
  /** The tree has all its blocks, or will not be written. */
  endTree(): void {
    this.isTreeOnItsWay = false
  }

  /** Up to `wanted` blocks next to each other, for contents. */
  take(wanted: number): Run {
    return this.taken(this.find(Math.min(wanted, SEGMENT_BLOCKS), this.reserve, false))
  }
  /** The same for the tree that is being written, also from the reserve. */
  takeForTree(wanted: number): Run {
    return this.taken(this.find(Math.min(wanted, SEGMENT_BLOCKS), 0, true))
  }
  private taken(run: Run): Run {
    this.mark(run.block, run.count)
    this.hand = run.block + run.count
    return run
  }

  private find(wanted: number, reserve: number, isForTree: boolean): Run {
    const least = Math.min(wanted, this.shortRun)
    const here = this.hand < this.segments * SEGMENT_BLOCKS ? segmentOf(this.hand) : 0
    if (this.useOf(here) === SegmentUse.CONTENTS) {
      const next = this.runIn(here, this.hand % SEGMENT_BLOCKS, wanted, least, isForTree)
      if (next) return next
    }
    const found = this.search(here, wanted, least, this.fullest, isForTree)
    if (found) return found
    const piece =
      this.savesSegments(isForTree) && this.search(here, wanted, 1, SEGMENT_BLOCKS - 1, isForTree)
    if (piece) return piece
    try {
      return { block: this.takeEmpty(reserve, isForTree) * SEGMENT_BLOCKS, count: wanted }
    } catch (error) {
      const last = this.search(here, wanted, 1, SEGMENT_BLOCKS - 1, isForTree)
      if (last) return last
      throw error
    }
  }

  /** An empty segment for contents or a tree, and one that nothing was written to before what is set aside. */
  private takeEmpty(reserve: number, isForTree: boolean): number {
    while (!this.isDeviceFull && this.empty <= reserve) this.grow()
    // What the log has given back is left for the log, or that would have to be written once more each time.
    const wantsWhole = this.whole > this.reserve + ASIDE + RESERVE
    const segment = this.emptyNow > reserve ? this.pickEmpty(isForTree, wantsWhole) : undefined
    if (segment !== undefined) return segment
    if (!this.isDeviceFull) return this.grow()
    // Nobody else asks in the last save, and that one is tried until the device has room again.
    this.probe()
    return this.takeEmpty(reserve, isForTree)
  }

  /**
   * With only the reserve left, single blocks come before an empty segment. A tree may take one of those, but contents would
   * then fill the rest of it, and the log might never get it back.
   */
  private savesSegments(isForTree: boolean): boolean {
    if (this.isDeviceFull) return this.whole <= this.reserve
    return this.empty <= this.reserve && (isForTree || this.isAtLimit || !this.mayGrow)
  }

  private search(
    from: number,
    wanted: number,
    least: number,
    fullest: number,
    isForTree: boolean,
  ): Run | undefined {
    for (let i = 0; i < this.segments; i++) {
      const segment = (from + i) % this.segments
      if (!this.hasPieces(segment) || this.used.countIn(segment) > fullest) continue
      const run = this.runIn(segment, 0, wanted, least, isForTree)
      if (run) return run
    }
    return undefined
  }

  /**
   * Is there room in single runs, and not only as a whole segment? On a full device also in an empty one of which only a part was
   * ever written. `free` counts that part.
   */
  private hasPieces(segment: number): boolean {
    const use = this.useOf(segment)
    const isPart = this.isDeviceFull && !this.written.isWhole(segment)
    return use === SegmentUse.CONTENTS || (use === SegmentUse.EMPTY && isPart)
  }

  /**
   * Others take the segments first that the tree may not have, so that what was kept for it is still there. After that it
   * counts whether all of the segment was written once.
   */
  private pickEmpty(isForTree: boolean, wantsWhole: boolean): number | undefined {
    let best: number | undefined
    let highest = -1
    for (let segment = 0; segment < this.segments && highest < 3; segment++) {
      if (this.useOf(segment) !== SegmentUse.EMPTY) continue
      const isWhole = this.written.isWhole(segment)
      const isLate = this.isTreeOnItsWay && this.late.countIn(segment) > 0
      if ((isLate && isForTree) || (!isWhole && this.isDeviceFull)) continue
      const rank = (isLate !== isForTree ? 2 : 0) + (isWhole === wantsWhole ? 1 : 0)
      if (rank > highest) [best, highest] = [segment, rank]
    }
    return best
  }

  /** The first free run of at least `least` blocks in a segment, and at most `wanted` of it. */
  private runIn(
    segment: number,
    from: number,
    wanted: number,
    least: number,
    isForTree: boolean,
  ): Run | undefined {
    const base = segment * SEGMENT_BLOCKS
    let count = 0
    for (let i = from; i < SEGMENT_BLOCKS; i++) {
      const isLate = isForTree && this.late.has(base + i)
      const isRefused = this.isDeviceFull && !this.written.has(base + i)
      if (isLate || isRefused || this.isUsed(base + i)) {
        if (count >= least) return { block: base + i - count, count }
        count = 0
        continue
      }
      if (++count === wanted) return { block: base + i + 1 - count, count }
    }
    return count >= least ? { block: base + SEGMENT_BLOCKS - count, count } : undefined
  }

  /** An empty segment for a log, from the reserve if need be. */
  takeSegment(): number {
    const segment = this.pickEmpty(false, true) ?? this.grow()
    this.markLog(segment)
    return segment
  }

  markLog(segment: number): void {
    this.cover(segment)
    if (this.useOf(segment) !== SegmentUse.EMPTY)
      throw new Misfit(`segment ${segment} is not free for a log`)
    this.setUse(segment, SegmentUse.LOG)
    this.logs++
  }

  freeSegment(segment: number): void {
    if (this.useOf(segment) !== SegmentUse.LOG) throw new Error(`segment ${segment} has no log`)
    this.setUse(segment, SegmentUse.EMPTY)
    this.logs--
  }

  /** Whole blocks from `block` on. */
  write(from: Uint8Array, block: number): void {
    this.writeAt(from, block * PAGE)
  }
  writeAt(from: Uint8Array, at: number): void {
    const block = Math.floor(at / PAGE)
    const count = Math.ceil((at + from.length) / PAGE) - block
    const isNew = this.countWritten(block, count) < count
    // Whatever becomes of this write, a mark in its way is gone.
    if ((block + count) % SEGMENT_BLOCKS === 0) this.marked.delete(segmentOf(block))
    try {
      writeAll(this.file, from, at)
    } catch (error) {
      // Browsers have the same error for a full device and for a broken one. What follows is right for both.
      if (error instanceof NotWritten && !this.isInMemory)
        this.noteRefusal(error.errno, block, count)
      throw error
    }
    if (!isNew) return
    this.refusal = 0
    this.wrote(block, count)
  }
  /**
   * The one place that finds out that the device is full. From here on everybody goes by what was written before. If these blocks
   * were taken for such, the refusal shows that they are not.
   */
  private noteRefusal(errno: number, block: number, count: number): void {
    const isNews = !this.isDeviceFull
    this.wasRefused = true
    this.refusal = errno
    const wasWrong = this.uncount(block, count)
    this.hasLearned ||= isNews || wasWrong
  }
  /**
   * These have no place on the device. False when nobody thought so. Else the segment's mark was wrong, and was all that spoke for
   * its other free blocks.
   */
  private uncount(block: number, count: number): boolean {
    if (this.countWritten(block, count) === 0) return false
    const segment = segmentOf(block)
    if (this.useOf(segment) === SegmentUse.EMPTY && this.written.isWhole(segment)) this.whole--
    this.marked.delete(segment)
    // A log goes through its segment from the start, so everything before these was written.
    const isLog = this.useOf(segment) === SegmentUse.LOG
    const end = isLog ? (segment + 1) * SEGMENT_BLOCKS : block + count
    for (let i = block; i < end; i++) this.written.delete(i)
    if (!isLog) this.written.keepOnly(this.used, segment)
    return true
  }
  private countWritten(block: number, count: number): number {
    let found = 0
    for (let i = block; i < block + count; i++) if (this.written.has(i)) found++
    return found
  }
  /** These have a place on the device now, or have had one before. All are in one segment. A file in memory gives its places back. */
  wrote(block: number, count: number): void {
    if (this.isInMemory) return
    const segment = segmentOf(block)
    const wasWhole = this.written.isWhole(segment)
    for (let i = block; i < block + count; i++) this.written.add(i)
    const isWhole = this.written.isWhole(segment)
    if (isWhole && !wasWhole && this.useOf(segment) === SegmentUse.EMPTY) this.whole++
  }

  /** When most of the file is empty, give empty segments at its end back, but keep `blocks` free. */
  shrink(blocks: number): void {
    const kept = this.reserve + Math.ceil(blocks / SEGMENT_BLOCKS) + SPARE + AHEAD + ASIDE
    if (this.empty < kept + Math.max(8, this.segments >> 1)) return
    this.cutEnd(this.empty - kept)
  }
  /** The same with all of them. The file has room on the device again for what comes, and grows when it has to. */
  giveBack(): void {
    this.cutEnd(this.empty)
  }
  private cutEnd(most: number): void {
    let end = this.segments
    for (let left = most; end > 1 && left > 0; left--) {
      if (this.useOf(end - 1) !== SegmentUse.EMPTY) break
      end--
    }
    if (end === this.segments) return
    try {
      this.file.truncate(end * SEGMENT)
    } catch (error) {
      if (error instanceof HandleLost) throw error
      // It may stay as long as it is. A file system that writes every change to a new place needs room also for a shorter file.
      return
    }
    this.resize(end)
  }
}

/** Write all of `from`, or say that it did not happen. */
export function writeAll(file: DiskFile, from: Uint8Array, at: number): void {
  let wrote: number
  try {
    wrote = file.write(from, { at })
  } catch (error) {
    throw notWritten(error)
  }
  if (wrote !== from.length) throw new NotWritten(Errno.NOSPC, `${wrote} of ${from.length} bytes`)
}
