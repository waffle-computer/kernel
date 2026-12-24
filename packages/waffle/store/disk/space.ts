import { StoreErrno as Errno, PAGE } from "../../kernel/core.ts"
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
const RESERVE = 2
/** So many more are written once, ahead of time. */
const KEPT = 0
/** A log is in one segment and has the next one already. As long as it does not, contents may not take that one either. */
const FOR_LOG = 2 + RESERVE

const ZEROS = new Uint8Array(SEGMENT)

export const SegmentUse = { EMPTY: 0, CONTENTS: 1, LOG: 2 } as const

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
/** An open file that has ended is no answer of the disk. */
const notWritten = (error: unknown): unknown =>
  error instanceof HandleLost
    ? error
    : new NotWritten(isFull(error) ? Errno.NOSPC : Errno.IO, error)

function bitsIn(word: number): number {
  let count = 0
  for (let left = word; left !== 0; left &= left - 1) count++
  return count
}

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
  private used = new Int32Array(0)
  private usedIn = new Uint16Array(0)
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
  /** Where the last run ended. */
  private hand = ROOT_BLOCKS
  /** Blocks in use for anything but logs. */
  contents = 0
  /** A bit for each block that was freed since the tree that is being written began. Not for that tree, see `Checkpoint`. */
  private late = new Int32Array(0)
  private isTreeOnItsWay = false
  /** A bit for each block that was written, now or before this mount. The device has room for those, whatever comes. */
  private written = new Int32Array(0)
  /**
   * Why the device has refused a write where the file had nothing yet. It lets a file get longer than it has room for. Until it
   * takes such a write, only blocks count that were written before.
   */
  private refusal = 0
  /** It has refused something in this save already. One try for each is enough. */
  private wasAsked = false
  /** Blocks that a commit after a gap has too. Whoever gives one up first leaves it to the other. */
  private readonly shared = new Set<number>()

  constructor(readonly file: DiskFile) {
    this.resize(Math.floor(file.getSize() / SEGMENT))
    if (this.segments === 0) this.grow()
    this.mark(0, ROOT_BLOCKS)
  }

  /** Each save says whether it has to do with the file as long as it is. */
  beginSave(mustFit: boolean): void {
    this.mustFit = mustFit
    this.wasAsked = false
  }
  /** False while nobody can wait until the file has grown. Then it grows only for what has no other place. */
  get mayGrow(): boolean {
    return !this.mustFit
  }

  private resize(segments: number): void {
    if (segments > this.uses.length) {
      const room = Math.max(segments, this.uses.length * 2, 16)
      const [used, usedIn, uses] = [this.used, this.usedIn, this.uses]
      this.used = new Int32Array(room * BIT_WORDS)
      this.used.set(used)
      const { late } = this
      this.late = new Int32Array(room * BIT_WORDS)
      this.late.set(late)
      const { written } = this
      this.written = new Int32Array(room * BIT_WORDS)
      this.written.set(written)
      this.usedIn = new Uint16Array(room)
      this.usedIn.set(usedIn)
      this.uses = new Uint8Array(room)
      this.uses.set(uses)
    }
    if (segments < this.segments)
      this.written.fill(0, segments * BIT_WORDS, this.segments * BIT_WORDS)
    this.empty += segments - this.segments
    this.segments = segments
    this.most = Math.max(this.most, segments)
  }
  /** The browser gives this site so many bytes more. */
  learnMost(bytesLeft: number): void {
    this.most = Math.min(this.segments + Math.floor(bytesLeft / SEGMENT), MOST_SEGMENTS)
  }

  /** After a mount: the file may be shorter than what was in use when the map was written, or than the log says. */
  fit(): void {
    const segments = Math.floor(this.file.getSize() / SEGMENT)
    let end = this.segments
    while (end > segments && this.uses[end - 1] === SegmentUse.EMPTY) end--
    this.resize(end)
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

  /** Another owner may have changed what is there, or nobody asked for long. The next write shows how it is now. */
  forgetRefusal(): void {
    this.refusal = 0
  }
  private isWritten(block: number): boolean {
    return (this.written[block >> 5]! & (1 << (block & 31))) !== 0
  }
  private isWhole(segment: number): boolean {
    for (let i = segment * BIT_WORDS; i < (segment + 1) * BIT_WORDS; i++)
      if (this.written[i] !== -1) return false
    return true
  }
  /** Empty segments that can be written for sure. */
  private get whole(): number {
    let count = 0
    for (let segment = 0; segment < this.segments; segment++)
      if (this.uses[segment] === SegmentUse.EMPTY && this.isWhole(segment)) count++
    return count
  }
  /** Free blocks of that kind. */
  private get writtenFree(): number {
    let count = 0
    for (let i = 0; i < this.segments * BIT_WORDS; i++)
      if (this.uses[Math.floor(i / BIT_WORDS)] !== SegmentUse.LOG)
        count += bitsIn(this.written[i]! & ~this.used[i]!)
    return count
  }
  private get emptyLeft(): number {
    return this.refusal === 0 ? this.empty : this.whole
  }
  /** Is there room on the device again? One write where nothing was yet shows it. */
  private probe(): void {
    if (this.wasAsked) throw new NotWritten(this.refusal, "the device is full")
    let block = ROOT_BLOCKS
    while (block < this.segments * SEGMENT_BLOCKS && !this.isHollow(block)) block++
    if (block === this.segments * SEGMENT_BLOCKS) this.grow()
    this.write(ZEROS.subarray(0, PAGE), block)
  }
  private isHollow(block: number): boolean {
    const isLog = this.uses[Math.floor(block / SEGMENT_BLOCKS)] === SegmentUse.LOG
    return !isLog && !this.isUsed(block) && !this.isWritten(block)
  }
  /**
   * Write one more segment that the log or a tree could need once the device is full, in all of the blocks where nothing was yet.
   * Without those no file could be deleted then. False when there is none.
   */
  fill(): boolean {
    const segment = this.refusal === 0 ? this.nextToFill() : undefined
    if (segment === undefined) return false
    for (let i = 0; i < SEGMENT_BLOCKS;) {
      const from = i
      while (i < SEGMENT_BLOCKS && !this.isWritten(segment * SEGMENT_BLOCKS + i)) i++
      if (i > from)
        this.write(ZEROS.subarray(0, (i - from) * PAGE), segment * SEGMENT_BLOCKS + from)
      else i++
    }
    return true
  }
  private nextToFill(): number | undefined {
    const hasReserve = this.whole >= this.reserve + KEPT
    for (let segment = 0; segment < this.segments; segment++) {
      const use = this.uses[segment]
      const isNeeded = use === SegmentUse.LOG || (use === SegmentUse.EMPTY && !hasReserve)
      if (isNeeded && !this.isWhole(segment)) return segment
    }
    return undefined
  }

  /** Blocks that contents can still get without the file growing. */
  get free(): number {
    if (this.refusal !== 0)
      return this.writtenFree - Math.min(this.whole, this.reserve) * SEGMENT_BLOCKS
    const inUse = this.segments - this.empty - this.logs
    return (inUse + Math.max(0, this.empty - this.reserve)) * SEGMENT_BLOCKS - this.contents
  }

  /** Blocks that nothing uses, also those that the file does not have yet. */
  get unused(): number {
    if (this.refusal !== 0) return this.writtenFree
    return (this.most - this.logs) * SEGMENT_BLOCKS - this.contents
  }

  get reserve(): number {
    return Math.max(RESERVE, FOR_LOG - this.logs)
  }
  /** The log could soon need an empty segment that is not there. */
  get isShortOfSegments(): boolean {
    return this.emptyLeft < this.reserve
  }
  /** Have `blocks` free ones and the whole reserve, if the file may grow. 0, or the errno that kept it from growing. */
  ensure(blocks: number, more = 0): number {
    try {
      if (this.refusal !== 0 && !this.hasRoom(blocks, more)) this.probe()
      while (!this.hasRoom(blocks, more)) this.grow()
      return 0
    } catch (error) {
      if (error instanceof NotWritten) return error.errno
      throw error
    }
  }
  /** The same, as it is now. `more`: so many empty segments beside all that. */
  hasRoom(blocks: number, more = 0): boolean {
    return this.free >= blocks + more * SEGMENT_BLOCKS && this.emptyLeft >= this.reserve + more
  }
  /** `written` blocks can be written and `blocks` more promised, and the file stays as long as it is, also when the free ones are far apart. */
  isEnough(blocks: number, written: number): boolean {
    return this.hasRoom(blocks, SPARE + Math.ceil(written / SEGMENT_BLOCKS))
  }
  /** Grow until that is so, and for some time after. 0, or the errno that kept the file from growing. */
  growAhead(blocks: number, written: number): number {
    return this.ensure(blocks, SPARE + Math.ceil(written / SEGMENT_BLOCKS) + AHEAD)
  }

  isUsed(block: number): boolean {
    return (this.used[block >> 5]! & (1 << (block & 31))) !== 0
  }

  /** `count` blocks that a mount found in the log are in use, in whatever segments they are. */
  markRun(block: number, count: number): void {
    for (let done = 0; done < count;) {
      const n = Math.min(count - done, SEGMENT_BLOCKS - ((block + done) % SEGMENT_BLOCKS))
      this.cover(Math.floor((block + done) / SEGMENT_BLOCKS))
      this.mark(block + done, n)
      this.noteWritten(block + done, n)
      done += n
    }
  }
  /** From the map: all blocks of a segment at once. */
  markSegment(segment: number, bits: Int32Array): void {
    let count = 0
    for (const word of bits) count += bitsIn(word)
    if (count === 0) return
    this.cover(segment)
    this.used.set(bits, segment * BIT_WORDS)
    for (const [i, word] of bits.entries()) this.written[segment * BIT_WORDS + i]! |= word
    if (segment === 0) count -= ROOT_BLOCKS
    this.usedIn[segment]! += count
    this.contents += count
    if (this.uses[segment] !== SegmentUse.EMPTY) return
    this.uses[segment] = SegmentUse.CONTENTS
    this.empty--
  }
  private cover(segment: number): void {
    if (segment >= this.segments) this.resize(segment + 1)
  }

  /**
   * Keep a block that a commit after a gap names, also when something else has it: what that wrote there is gone, or never
   * arrived. False when it is not kept.
   */
  keep(block: number): boolean {
    const segment = Math.floor(block / SEGMENT_BLOCKS)
    if ((block + 1) * PAGE > this.file.getSize()) return false
    this.cover(segment)
    if (this.uses[segment] === SegmentUse.LOG) return false
    if (this.isUsed(block)) this.shared.add(block)
    else this.mark(block, 1)
    this.noteWritten(block, 1)
    return true
  }
  isShared(block: number): boolean {
    return this.shared.has(block)
  }
  /** The same for a segment of their log. */
  keepLog(segment: number): boolean {
    this.cover(segment)
    if (this.uses[segment] !== SegmentUse.EMPTY) return false
    this.foundLog(segment)
    return true
  }

  /** The bits of every segment that has no log, as they are now. */
  picture(): Int32Array {
    return this.used.slice(0, this.segments * BIT_WORDS)
  }

  /** `count` blocks of one segment are in use for contents. */
  mark(block: number, count: number): void {
    const segment = Math.floor(block / SEGMENT_BLOCKS)
    if (segment >= this.segments || this.uses[segment] === SegmentUse.LOG)
      throw new Misfit(`block ${block} is not one for contents`)
    if (this.uses[segment] === SegmentUse.EMPTY) {
      this.uses[segment] = SegmentUse.CONTENTS
      this.empty--
    }
    for (let i = block; i < block + count; i++) {
      if (this.isUsed(i)) throw new Misfit(`block ${i} is used twice`)
      this.used[i >> 5]! |= 1 << (i & 31)
    }
    this.usedIn[segment]! += count
    this.contents += count
  }

  release(block: number): void {
    if (this.shared.delete(block)) return
    const segment = Math.floor(block / SEGMENT_BLOCKS)
    if (block < ROOT_BLOCKS || !this.isUsed(block))
      throw new Misfit(`block ${block} was not in use`)
    this.used[block >> 5]! &= ~(1 << (block & 31))
    if (this.isTreeOnItsWay) this.late[block >> 5]! |= 1 << (block & 31)
    this.contents--
    if (--this.usedIn[segment]! > 0) return
    this.uses[segment] = SegmentUse.EMPTY
    this.empty++
  }

  /** From now on, note which blocks are freed. */
  beginTree(): void {
    this.late.fill(0)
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
    const least = Math.min(wanted, SHORT_RUN)
    const here =
      this.hand < this.segments * SEGMENT_BLOCKS ? Math.floor(this.hand / SEGMENT_BLOCKS) : 0
    if (this.uses[here] === SegmentUse.CONTENTS) {
      const next = this.runIn(here, this.hand % SEGMENT_BLOCKS, wanted, least, isForTree)
      if (next) return next
    }
    const found = this.search(here, wanted, least, SEGMENT_BLOCKS - WORTH_FILLING, isForTree)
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

  private takeEmpty(reserve: number, isForTree: boolean): number {
    if (this.refusal === 0) {
      while (this.empty <= reserve) this.grow()
      return this.pickEmpty(isForTree, isForTree || this.whole > this.reserve + KEPT) ?? this.grow()
    }
    const segment = this.whole > reserve ? this.pickEmpty(isForTree, true) : undefined
    if (segment === undefined) throw new NotWritten(this.refusal, "the device is full")
    return segment
  }

  /**
   * With only the reserve left, single blocks come before an empty segment. A tree may take one of those, but contents would
   * then fill the rest of it, and the log might never get it back.
   */
  private savesSegments(isForTree: boolean): boolean {
    if (this.refusal !== 0) return this.whole <= this.reserve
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
      if (this.uses[segment] !== SegmentUse.CONTENTS || this.usedIn[segment]! > fullest) continue
      const run = this.runIn(segment, 0, wanted, least, isForTree)
      if (run) return run
    }
    return undefined
  }

  /**
   * Others take the segments first that the tree may not have, so that what was kept for it is still there. After that it
   * counts whether something was written in all of the segment before.
   */
  private pickEmpty(isForTree: boolean, wantsWhole: boolean): number | undefined {
    let best: number | undefined
    let highest = -1
    for (let segment = 0; segment < this.segments && highest < 3; segment++) {
      if (this.uses[segment] !== SegmentUse.EMPTY) continue
      const isWhole = this.isWhole(segment)
      const isLate = this.isLate(segment)
      if ((isLate && isForTree) || (!isWhole && this.refusal !== 0)) continue
      const rank = (isLate !== isForTree ? 2 : 0) + (isWhole === wantsWhole ? 1 : 0)
      if (rank > highest) [best, highest] = [segment, rank]
    }
    return best
  }
  private isLate(segment: number): boolean {
    if (!this.isTreeOnItsWay) return false
    for (let i = segment * BIT_WORDS; i < (segment + 1) * BIT_WORDS; i++)
      if (this.late[i] !== 0) return true
    return false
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
      const isLate = isForTree && (this.late[(base + i) >> 5]! & (1 << (i & 31))) !== 0
      const isRefused = this.refusal !== 0 && !this.isWritten(base + i)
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

  /** One that a mount finds. Whoever took it has written all of it. */
  foundLog(segment: number): void {
    this.markLog(segment)
    this.noteWritten(segment * SEGMENT_BLOCKS, SEGMENT_BLOCKS)
  }
  markLog(segment: number): void {
    this.cover(segment)
    if (this.uses[segment] !== SegmentUse.EMPTY)
      throw new Misfit(`segment ${segment} is not free for a log`)
    this.uses[segment] = SegmentUse.LOG
    this.empty--
    this.logs++
  }

  freeSegment(segment: number): void {
    if (this.uses[segment] !== SegmentUse.LOG) throw new Error(`segment ${segment} has no log`)
    this.uses[segment] = SegmentUse.EMPTY
    this.empty++
    this.logs--
  }

  /** Whole blocks from `block` on. */
  write(from: Uint8Array, block: number): void {
    this.writeAt(from, block * PAGE)
  }
  writeAt(from: Uint8Array, at: number): void {
    const block = Math.floor(at / PAGE)
    const count = Math.ceil((at + from.length) / PAGE) - block
    const isNew = !this.areWritten(block, count)
    try {
      writeAll(this.file, from, at)
    } catch (error) {
      this.wasAsked = true
      // Browsers have the same error for a full device and for a broken one. What follows is right for both.
      if (error instanceof NotWritten && isNew) this.refusal = error.errno
      throw error
    }
    if (!isNew) return
    this.refusal = 0
    this.noteWritten(block, count)
  }
  private areWritten(block: number, count: number): boolean {
    for (let i = block; i < block + count; i++) if (!this.isWritten(i)) return false
    return true
  }
  private noteWritten(block: number, count: number): void {
    for (let i = block; i < block + count; i++) this.written[i >> 5]! |= 1 << (i & 31)
  }
  get isRefusing(): boolean {
    return this.refusal !== 0
  }

  /** When most of the file is empty, give empty segments at its end back, but keep `blocks` free. */
  shrink(blocks: number): void {
    const kept = this.reserve + Math.ceil(blocks / SEGMENT_BLOCKS) + SPARE + AHEAD
    if (this.empty < kept + Math.max(8, this.segments >> 1)) return
    let end = this.segments
    let spare = this.empty - kept
    while (end > 1 && spare > 0 && this.uses[end - 1] === SegmentUse.EMPTY) {
      end--
      spare--
    }
    if (end === this.segments) return
    this.file.truncate(end * SEGMENT)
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
