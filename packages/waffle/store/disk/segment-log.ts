import { checksum } from "../log/checksum.ts"
import { Errno } from "../../kernel/tables/files.ts"
import { PAGE, PAGE_WORDS } from "../../kernel/tables/store.ts"
import { Damaged } from "./damage.ts"
import { type DiskFile, readAt, Unreadable } from "./disk-file.ts"
import { isThereFrom } from "./flushes.ts"
import { NotWritten, SEGMENT, SEGMENT_BLOCKS, type Space } from "./space.ts"

/**
 * The log is a chain of 1 MiB segments anywhere in the volume's file. It holds groups of chunks. One group is one
 * commit, and counts only when all its chunks are whole. A group begins at a full block, so that writing it can never
 * hurt one that was saved before. A chunk ends with its group or with its segment.
 *
 * chunk: checksum of the rest, magic, volume, group, piece, bytes of the body, flags, next segment, checksum of the chunk before | body
 *
 * The last word makes sure that a chunk which an earlier, cut-off attempt left behind is never taken for the next one.
 * Each chunk can be checked by itself, so a mount can tell a gap in the middle from the end.
 */
const CHUNK_MAGIC = 0x4b4e_4843
const Chunk = {
  SUM: 0,
  MAGIC: 1,
  VOLUME: 2,
  GROUP: 3,
  PIECE: 4,
  BYTES: 5,
  FLAGS: 6,
  NEXT: 7,
  PREVIOUS: 8,
  WORDS: 9,
} as const
const CHUNK_HEADER = Chunk.WORDS * 4
const ChunkFlag = { LAST: 1 } as const
/** After a gap the groups go on so far above every number that was seen that none which is still somewhere can follow them. Files too. */
export const NUMBERS_LEFT_OUT = 1 << 20
/** In the file a number is one signed word. The one after this would be negative there, and a mount would end the log before it. */
const LAST_GROUP = 0x7fff_ffff
const noNumber = (): NotWritten => new NotWritten(Errno.NOSPC, "the log has no number left")
/** A new tree is begun after 4 MiB of log. More than this comes only from pages that never live long enough to finish one. */
const SEGMENTS_MOST = 16

/** Where the next group goes. */
export interface LogPlace {
  readonly segment: number
  /** Byte offset in the segment, always at a full block. */
  readonly at: number
  /** Number and checksum of the group before. */
  readonly group: number
  readonly sum: number
}
/** Everything a failed group must put back. */
interface Position extends LogPlace {
  /** The segment that follows, or 0 when none is chosen yet. */
  readonly next: number
  readonly written: number
  /**
   * Only the chunks before a segment say where it is. From so many flushes on they are there for sure, for `segment` and
   * for `next`.
   */
  readonly from: number
  readonly nextFrom: number
}
const UNWRITTEN = { next: 0, written: 0, from: 0, nextFrom: 0 } as const
/** One group with all its records. */
export interface Group {
  readonly number: number
  readonly words: Int32Array
}
/** Whole groups that the log does not lead to, because one before them is missing. */
export interface Later {
  /** Oldest first. More of them can be missing in between. */
  readonly groups: readonly Group[]
  /** The segments they are in, and the one that leads there. */
  readonly segments: ReadonlySet<number>
  /** The highest number of any chunk behind the place, or 0. */
  readonly seen: number
}
/** The same with what the device cannot read there. */
interface Search extends Later {
  /** Why one of those chunks cannot be read, although its beginning says that it is one. */
  readonly unread: Unreadable | undefined
  /** Blocks behind the place that cannot be read at all. Nearly always nothing is there, but any of them can have a later group. */
  readonly unsure: readonly number[]
}
/** What a chunk must be checked against, two words of the volume's random number. */
export type LogId = readonly [number, number]

/** The position behind a chunk of so many bytes: the next full block, in the next segment when this one is full. */
function after(place: Position, bytes: number, group: number, sum: number): Position {
  const { next, at, nextFrom } = place
  const end = Math.ceil((at + bytes) / PAGE) * PAGE
  const written = place.written + end - at
  if (end < SEGMENT) return { ...place, at: end, group, sum, written }
  return { segment: next, next: 0, at: 0, group, sum, written, from: nextFrom, nextFrom: 0 }
}

export class SegmentLog {
  private readonly chunk = new Uint8Array(SEGMENT)
  private readonly words = new Int32Array(this.chunk.buffer)
  private here: Position
  /** Segments that hold what a mount reads, and the one that comes next. */
  readonly segments: number[]
  /** After a gap no number is left behind all that were seen. */
  private cannotStartOver = false
  /** Where the last group began. */
  private before: LogPlace
  /** See `Search`. */
  private unsure: readonly number[]

  constructor(
    private readonly space: Space,
    private readonly id: LogId,
    place: LogPlace,
    found?: Reader,
  ) {
    this.here = found?.here ?? { ...place, ...UNWRITTEN }
    this.segments = found?.segments ?? [place.segment]
    this.before = found?.before ?? place
    // After a gap the log goes on elsewhere, and what is here stays.
    this.unsure = found && !found.hasGap ? found.unsure : []
    for (const segment of this.segments) {
      space.markLog(segment)
      space.wrote(segment * SEGMENT_BLOCKS, this.writtenIn(segment))
    }
  }
  /** So many blocks from its start on: the log goes through a segment from end to end, and leaves it only when it is full. */
  private writtenIn(segment: number): number {
    if (segment === this.here.segment) return this.here.at / PAGE
    return segment === this.here.next ? 0 : SEGMENT_BLOCKS
  }

  /** Bytes in this log so far, since it was opened. */
  get length(): number {
    return this.here.written
  }
  /** So long that the next tree, and giving up the old one, cannot wait for more commits. */
  get isLong(): boolean {
    return this.segments.length > SEGMENTS_MOST
  }
  /** Once a tree has all that is in the log now, at least one whole segment is free again. */
  get hasPast(): boolean {
    return this.segments[0] !== this.here.segment
  }
  /** The number of the last group. */
  get group(): number {
    return this.here.group
  }

  /** There can be another group. */
  get hasNumber(): boolean {
    return this.here.group < LAST_GROUP && !this.cannotStartOver
  }
  /** Throws `NotWritten` when there can't. */
  requireNumber(): void {
    if (!this.hasNumber) throw noNumber()
  }

  /**
   * The next group can be found after `flushes` flushes, whichever of the last ones are missing. A mount that finds none of
   * the groups before it would not know in which segment to look, and could not tell that something is missing. Only very
   * large groups, which go through a whole segment within a few flushes, have to wait for this.
   */
  isReady(flushes: number): boolean {
    return flushes >= this.here.from
  }

  /** Where the next group goes. A mount that has the state as of now can go on here. */
  get place(): LogPlace {
    const { segment, at, group, sum } = this.here
    return { segment, at, group, sum }
  }

  /** The segments that the next groups go to. Behind the last one, they hold nothing that anybody needs. */
  get ahead(): readonly number[] {
    const { segment, next } = this.here
    return next === 0 ? [segment] : [segment, next]
  }

  /** All of those have a place on the device, so the next group finds room on a full one. After them it takes a segment of the reserve. */
  get isAheadWritten(): boolean {
    return this.ahead.every((segment) => this.space.written.isWhole(segment))
  }

  /** No mount reads what is before this place any more. Some segments may be `kept` for another reason. */
  dropBefore({ segment }: LogPlace, kept: ReadonlySet<number>): void {
    for (const old of this.segments.splice(0, this.segments.indexOf(segment)))
      if (!kept.has(old)) this.space.freeSegment(old)
  }

  /**
   * Go on in a segment of its own, and touch nothing that lies behind the last group. A new tree has to lead there. `seen`
   * is the highest number that anything in the file says.
   *
   * The segment can have groups of an earlier try that no root record leads to any more, and the device may not give them now. Those
   * must not follow the new ones. So the first group follows a random number, which no older one names. And no older one should have a
   * number that a mount would take for a later group. The earlier try left out as many numbers as this one, so twice as many are
   * enough for one try that can't be read. After several of them an older group can have a higher number. It still doesn't count, but
   * a start can take it for the sign of a loss that there wasn't.
   */
  startOver(seen: number): void {
    if (this.here.group > seen) return
    const segment = this.space.takeSegment()
    const group = this.numberBehind(seen, segment)
    this.segments.push(segment)
    const sum = crypto.getRandomValues(new Int32Array(1))[0]!
    this.here = { segment, at: 0, group, sum, ...UNWRITTEN, written: this.here.written }
    this.before = this.place
  }

  /** The number that a new log in this segment goes on from. Gives the segment back when it throws. */
  private numberBehind(seen: number, segment: number): number {
    try {
      const { highest, isSure } = numbersIn(this.space.file, this.id, segment)
      const group = Math.max(seen, highest) + (isSure ? 1 : 2) * NUMBERS_LEFT_OUT
      this.cannotStartOver = group >= LAST_GROUP
      this.requireNumber()
      return group
    } catch (error) {
      this.space.freeSegment(segment)
      throw error
    }
  }

  /** Write one group, for flush number `flush`. Either all of it is there afterwards, or the log is as before and this throws. */
  append(parts: readonly Int32Array[], flush: number): void {
    this.requireNumber()
    const { here } = this
    const segments = this.segments.length
    const place = this.place
    try {
      this.write(parts, here.group + 1, flush)
      this.before = place
    } catch (error) {
      for (const segment of this.segments.splice(segments)) this.space.freeSegment(segment)
      this.here = here
      throw error
    }
  }

  private write(parts: readonly Int32Array[], group: number, flush: number): void {
    const { words } = this
    let piece = 0
    let used = Chunk.WORDS as number
    for (const part of parts) {
      for (let i = 0; i < part.length;) {
        let room = (SEGMENT - this.here.at) / 4 - used
        if (room === 0) {
          this.chooseNext(flush)
          this.writeChunk(used, group, piece++, 0)
          used = Chunk.WORDS
          room = SEGMENT / 4 - used
        }
        const n = Math.min(part.length - i, room)
        words.set(part.subarray(i, i + n), used)
        used += n
        i += n
      }
    }
    this.chooseNext(flush)
    this.writeChunk(used, group, piece, ChunkFlag.LAST)
  }

  /** The first chunk in a segment says which one comes after it, and all others there do too. */
  private chooseNext(flush: number): void {
    if (this.here.next !== 0) return
    const next = this.space.takeSegment()
    this.segments.push(next)
    this.here = { ...this.here, next, nextFrom: isThereFrom(flush) }
  }

  private writeChunk(used: number, group: number, piece: number, flags: number): void {
    const { segment, next, at, sum } = this.here
    const w = this.words
    w.set([0, CHUNK_MAGIC, this.id[0], group, piece, (used - Chunk.WORDS) * 4, flags, next, sum])
    w[Chunk.SUM] = checksum(w, Chunk.MAGIC, used, this.id[1])
    // Whole blocks. When the device can't read what was there, it can't change a part of it either.
    const end = Math.ceil(used / PAGE_WORDS) * PAGE_WORDS
    this.space.writeAt(
      this.chunk.fill(0, used * 4, end * 4).subarray(0, end * 4),
      segment * SEGMENT + at,
    )
    this.here = after(this.here, used * 4, group, w[Chunk.SUM]!)
  }

  /** Write the last group once more, as it is in the file, and hand out its records. */
  repeat(): Int32Array | undefined {
    if (this.before.group === this.here.group) return undefined
    const reader = new Reader(this.space.file, this.id, this.before)
    const words = reader.group()
    if (!words) throw new Damaged("the last commit")
    for (const { at, bytes } of reader.chunks) this.space.writeAt(bytes, at)
    return words
  }

  /** The next `count` blocks have a place on the device for certain, as far as the segment goes. Throws `NotWritten`. */
  secure(count: number): void {
    const { segment, at } = this.here
    const next = segment * SEGMENT_BLOCKS + at / PAGE
    const end = Math.min(next + count, (segment + 1) * SEGMENT_BLOCKS)
    let from = next
    while (from < end && this.space.written.has(from)) from++
    if (from < end) this.space.write(new Uint8Array((end - from) * PAGE), from)
  }

  /**
   * Leave nothing where the next group goes. The owner before may have written one there whose contents did not all
   * arrive, so that the mount left it out. The next one gets the same number and follows the same group. Should a crash
   * then keep its contents and lose its chunk, the old chunk would fit them and count again. No other place can hold
   * such a group, because only one is ever on its way to the disk.
   */
  clearNext(): void {
    const { segment, at } = this.here
    this.space.writeAt(new Uint8Array(PAGE), segment * SEGMENT + at)
    this.clearUnsure()
  }
  /**
   * The page has heard that something may be missing. A block that is written anew can be read again, so the next mount has nothing to
   * tell of it. Where that fails, it tells once more.
   */
  private clearUnsure(): void {
    const { ahead, unsure } = this
    this.unsure = []
    try {
      for (const block of unsure)
        if (ahead.includes(Math.floor(block / SEGMENT_BLOCKS)))
          this.space.write(new Uint8Array(PAGE), block)
    } catch (error) {
      if (!(error instanceof NotWritten)) throw error
    }
  }

  /**
   * Read the log from a place on and hand every whole group to `apply`, as one run of words. A group that was flushed
   * counts, whatever became of its contents: each page of them is checked when it is read. That is so for every group
   * with something after it, because that was begun later, and up to number `told.saved`. Of any other last group nobody can
   * say it. So `isWhole` decides whether the contents it names have arrived; if not, the log ends before it.
   */
  static read(
    file: DiskFile,
    id: LogId,
    place: LogPlace,
    told: Told,
    apply: (words: Int32Array) => void,
    isWhole: (words: Int32Array) => boolean,
  ): Reader {
    const reader = new Reader(file, id, place, told)
    const { saved } = told
    let last = reader.group()
    let before: Int32Array | undefined
    while (last) {
      const next = reader.group()
      if (!next) break
      apply(last)
      before = last
      last = next
    }
    reader.lookFurther()
    const { group } = reader.here
    // Only one group can be on its way to the disk at a time. So one that is further on proves that the next one is missing.
    reader.isCut = saved > group || reader.later.seen > group + 1
    if (!last) return reader
    const isHurt = !isWhole(last)
    const wasFlushed = saved >= group || reader.later.seen > group
    if (!isHurt || wasFlushed) {
      apply(last)
      reader.isHurt = isHurt
      return reader
    }
    reader.leftOut = { number: group, words: last }
    reader.stepBack()
    if (!before || isWhole(before)) return reader
    // Only the group that is left out proves that the one before it was saved. Without it, that one would be left out next.
    reader.isHurt = true
    reader.lookFurther()
    return reader
  }
}

/** What the root record says of the log. */
export interface Told {
  /** The highest group whose flush had returned. */
  readonly saved: number
  /**
   * A mount has left out the groups after this one, up to number `seen`. They do not count, whatever arrives later. `saved`
   * is never below `seen` then, so that every mount finds this gap until another log has begun.
   */
  readonly after: number
  readonly seen: number
}
interface Piece {
  readonly body: Int32Array
  readonly isLast: boolean
}

export class Reader {
  here: Position
  /** Groups behind this place are missing that were saved once. */
  isCut = false
  /** The last group before it counts, and contents of it are missing. */
  isHurt = false
  /** The last group had a whole log entry but lacked contents, so this mount went back one commit. */
  leftOut: Group | undefined
  later: Later = { groups: [], segments: new Set(), seen: 0 }
  /** See `Search`. */
  unsure: readonly number[] = []
  /** Where the last whole group began. */
  before: LogPlace
  readonly segments: number[]
  /** The chunks of the last group. */
  chunks: { at: number; bytes: Uint8Array }[] = []
  private back: Position
  private held = -1
  private words = new Int32Array(0)
  /** Blocks of that segment that the device cannot read, and why. */
  private readonly unread = new Map<number, Unreadable>()
  constructor(
    private readonly file: DiskFile,
    private readonly id: LogId,
    place: LogPlace,
    private readonly told?: Told,
  ) {
    this.segments = [place.segment]
    this.here = this.back = { ...place, ...UNWRITTEN }
    this.before = place
  }
  /** Something is missing that was saved once. */
  get hasGap(): boolean {
    return this.isCut || this.isHurt
  }

  /** The words of the next group, if all of it is there. */
  group(): Int32Array | undefined {
    const { here, chunks, told } = this
    if (told && here.group >= told.after && here.group < told.seen) return undefined
    this.chunks = []
    const parts: Int32Array[] = []
    for (;;) {
      const piece = this.piece(here.group + 1, parts.length)
      if (!piece) {
        this.here = here
        this.chunks = chunks
        return undefined
      }
      parts.push(piece.body)
      if (piece.isLast) break
    }
    this.back = here
    this.before = here
    this.here = { ...this.here, group: here.group + 1 }
    return together(parts)
  }

  /** The last group does not count. */
  stepBack(): void {
    this.here = this.back
    this.before = this.here
    const known = this.here.next === 0 ? this.here.segment : this.here.next
    this.segments.length = this.segments.indexOf(known) + 1
  }

  /**
   * Find what is behind the last group. Throws when the device cannot read a later one: that is a sign too that one before it
   * is missing, and nobody would keep for a rescue what it names.
   */
  lookFurther(): void {
    const { unread, unsure, ...later } = laterGroups(this.file, this.id, this.here, Infinity, this)
    if (unread) throw unread
    this.later = later
    this.unsure = unsure
  }

  private piece(group: number, piece: number): Piece | undefined {
    const { segment, at, sum } = this.here
    const words = this.chunkAt(segment, at)
    // The next group may be there. To end the log here would give it up.
    if (words instanceof Unreadable) throw words
    if (
      !words ||
      words[Chunk.GROUP] !== group ||
      words[Chunk.PIECE] !== piece ||
      words[Chunk.PREVIOUS] !== sum
    )
      return undefined
    const next = words[Chunk.NEXT]!
    if (this.segments.at(-1) !== next) this.segments.push(next)
    this.chunks.push({
      at: segment * SEGMENT + at,
      bytes: new Uint8Array(words.buffer, words.byteOffset, words.byteLength),
    })
    this.here = after({ ...this.here, next }, words.byteLength, this.here.group, words[Chunk.SUM]!)
    return {
      body: words.subarray(Chunk.WORDS),
      isLast: (words[Chunk.FLAGS]! & ChunkFlag.LAST) !== 0,
    }
  }

  /** The chunk at this place, if there is one of this volume and all of it is right. `Unreadable` when nobody can tell. */
  chunkAt(segment: number, at: number): Int32Array | Unreadable | undefined {
    if (this.held !== segment) this.bring(segment)
    const from = at / 4
    const w = this.words
    const bytes = w[from + Chunk.BYTES]!
    const isOne = this.groupAt(at) !== undefined
    if (!isOne || bytes < 0 || at + CHUNK_HEADER + bytes > SEGMENT) return this.unreadIn(at, 1)
    const to = from + Chunk.WORDS + bytes / 4
    if (w[from] !== checksum(w, from + Chunk.MAGIC, to, this.id[1]))
      return this.unreadIn(at, CHUNK_HEADER + bytes)
    return w.subarray(from, to)
  }
  /** What the beginning of a chunk in the same segment says, whether the rest is right or not. */
  groupAt(at: number): number | undefined {
    const from = at / 4
    const w = this.words
    const isOne = w[from + Chunk.MAGIC] === CHUNK_MAGIC && w[from + Chunk.VOLUME] === this.id[0]
    return isOne ? w[from + Chunk.GROUP] : undefined
  }
  private unreadIn(at: number, bytes: number): Unreadable | undefined {
    if (this.unread.size === 0) return undefined
    for (let block = Math.floor(at / PAGE); block * PAGE < at + bytes; block++) {
      const why = this.unread.get(block)
      if (why) return why
    }
    return undefined
  }

  /** A whole segment at once: a log of many small commits has hundreds of chunks, and each call costs 42 µs in Firefox. */
  private bring(segment: number): void {
    this.held = -1
    this.words = new Int32Array(SEGMENT / 4)
    this.unread.clear()
    try {
      readAt(this.file, new Uint8Array(this.words.buffer), segment * SEGMENT)
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error
      for (let block = 0; block < SEGMENT_BLOCKS; block++) this.bringBlock(segment, block)
    }
    this.held = segment
  }
  private bringBlock(segment: number, block: number): void {
    const bytes = new Uint8Array(this.words.buffer, block * PAGE, PAGE)
    try {
      readAt(this.file, bytes, segment * SEGMENT + block * PAGE)
    } catch (error) {
      if (!(error instanceof Unreadable)) throw error
      bytes.fill(0)
      this.unread.set(block, error)
    }
  }
}

/**
 * Look for whole groups behind a place in the log, whatever is missing between it and them. Every chunk names the segment
 * after its own, so one that is left leads on. `highest` ends the search where the log was begun anew later.
 */
export function laterGroups(
  file: DiskFile,
  id: LogId,
  place: LogPlace & { readonly next?: number },
  highest = Infinity,
  reader = new Reader(file, id, place),
): Search {
  const pieces = new Map<number, Int32Array[]>()
  const segments = new Set<number>()
  const known = new Set<number>()
  let seen = 0
  let unread: Unreadable | undefined
  const unsure: number[] = []
  for (const waiting = [place.next ?? 0, place.segment]; waiting.length > 0;) {
    const segment = waiting.pop()!
    if (segment === 0 || known.has(segment)) continue
    known.add(segment)
    for (let block = 0; block < SEGMENT_BLOCKS; block++) {
      const words = reader.chunkAt(segment, block * PAGE)
      const group = reader.groupAt(block * PAGE)
      const isBefore = segment === place.segment && block * PAGE < place.at
      if (words && !isBefore && group === undefined) unsure.push(segment * SEGMENT_BLOCKS + block)
      if (!words || group === undefined) continue
      const isLater = !isBefore && group > place.group && group <= highest
      if (words instanceof Unreadable && isLater) unread ??= words
      if (words instanceof Unreadable) continue
      if (isBefore || isLater) waiting.push(words[Chunk.NEXT]!)
      if (!isLater) continue
      segments.add(segment)
      seen = Math.max(seen, group)
      pieces.set(group, (pieces.get(group) ?? []).concat(words))
    }
  }
  const groups: Group[] = []
  for (const number of Array.from(pieces.keys()).toSorted((a, b) => a - b)) {
    const words = joined(pieces.get(number)!)
    if (words) groups.push({ number, words })
  }
  // The chunks before the place are the way to the others.
  if (segments.size > 0) segments.add(place.segment)
  return { groups, segments, seen, unread, unsure }
}

/** The highest number of any group that has a chunk in this segment, or 0. Not `isSure` when the device doesn't give all of them. */
function numbersIn(
  file: DiskFile,
  id: LogId,
  segment: number,
): { readonly highest: number; readonly isSure: boolean } {
  const reader = new Reader(file, id, { segment, at: 0, group: 0, sum: 0 })
  let highest = 0
  let isSure = true
  for (let at = 0; at < SEGMENT; at += PAGE) {
    const words = reader.chunkAt(segment, at)
    if (words instanceof Unreadable) isSure = false
    if (words instanceof Int32Array) highest = Math.max(highest, words[Chunk.GROUP]!)
  }
  return { highest, isSure }
}

/**
 * Does any group in the file have a higher number? For a file without a root record, so nothing tells how to check a chunk.
 * Each segment of a log begins with a chunk. In an old volume one of those is enough, so a large file is not read from end to end.
 */
export const hasGroupAbove = (file: DiskFile, number: number): boolean =>
  hasChunkAbove(file, number, PAGE) || hasChunkAbove(file, number, SEGMENT)
/**
 * Has this volume's log been begun anew after group `number`, see `startOver`? The old log doesn't lead there. Throws `Unreadable`
 * when nobody can tell.
 */
export const hasNewLog = (file: DiskFile, [volume]: LogId, number: number): boolean =>
  hasChunkAbove(file, number, PAGE, volume)

/** Only the first `bytes` of each segment. The first segment has the root records, and never a log. */
function hasChunkAbove(file: DiskFile, number: number, bytes: number, volume?: number): boolean {
  const words = new Int32Array(bytes / 4)
  for (let at = SEGMENT; at < file.getSize(); at += SEGMENT) {
    readAt(file, new Uint8Array(words.buffer), at)
    for (let chunk = 0; chunk < words.length; chunk += PAGE_WORDS) {
      const isAsked = volume === undefined || words[chunk + Chunk.VOLUME] === volume
      const isOne = words[chunk + Chunk.MAGIC] === CHUNK_MAGIC && isAsked
      if (isOne && words[chunk + Chunk.GROUP]! > number) return true
    }
  }
  return false
}

/** The records of a group, or undefined when one of its chunks is missing. */
function joined(chunks: readonly Int32Array[]): Int32Array | undefined {
  const bodies: Int32Array[] = []
  let chunk = chunks.find((words) => words[Chunk.PIECE] === 0)
  while (chunk) {
    bodies.push(chunk.subarray(Chunk.WORDS))
    if ((chunk[Chunk.FLAGS]! & ChunkFlag.LAST) !== 0) return together(bodies)
    const { [Chunk.SUM]: sum } = chunk
    chunk = chunks.find(
      (words) => words[Chunk.PIECE] === bodies.length && words[Chunk.PREVIOUS] === sum,
    )
  }
  return undefined
}

function together(parts: readonly Int32Array[]): Int32Array {
  if (parts.length === 1) return parts[0]!
  const all = new Int32Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}
