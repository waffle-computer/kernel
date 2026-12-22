import type { DiskFile } from "./disk-file.ts"
import { PAGE } from "./layout.ts"
import { checksum } from "./log-file.ts"
import { SEGMENT, type Space, writeAll } from "./space.ts"

/**
 * A log is a chain of 1 MiB segments anywhere in the volume's file. It holds groups of chunks. One group is one
 * commit, and counts only when all its chunks up to the one marked last are whole.
 *
 * chunk: magic, mark, mark, sequence, body bytes, flags, next segment, checksum | body
 *
 * Each checksum starts from the one before it. So a chunk that an earlier, cut-off attempt left behind is never taken
 * for the next one, even when it stands in the right place with the right number.
 */
const CHUNK_MAGIC = 0x4b48_4357
const CHUNK_WORDS = 8
const CHUNK_HEADER = CHUNK_WORDS * 4
const Chunk = { MAGIC: 0, MARK: 1, SEQUENCE: 3, BYTES: 4, FLAGS: 5, NEXT: 6, SUM: 7 } as const
const ChunkFlag = { LAST: 1 } as const
/** A segment with less room than this for a body is left for the next one. */
const LEAST_ROOM = 256

export type Mark = readonly [number, number]
export const newMark = (): Mark => {
  const mark = crypto.getRandomValues(new Int32Array(2))
  return [mark[0]!, mark[1]!]
}

/** Everything a failed group must put back. */
interface Position {
  readonly segment: number
  /** The segment that follows, or 0 when none is chosen yet. */
  readonly next: number
  /** Byte offset in the segment. */
  readonly at: number
  readonly sequence: number
  readonly chain: number
  readonly written: number
  readonly segments: number
}

export class SegmentLog {
  private readonly chunk = new Uint8Array(SEGMENT)
  private readonly words = new Int32Array(this.chunk.buffer)
  private used = 0
  private here: Position
  constructor(
    private readonly space: Space,
    readonly mark: Mark,
    readonly segments: number[],
    here?: Position,
  ) {
    this.here = here ?? { segment: segments[0]!, next: 0, at: 0, sequence: 1, chain: mark[0], written: 0, segments: 1 }
  }

  static create(space: Space): SegmentLog {
    return new SegmentLog(space, newMark(), [space.takeSegment()])
  }

  get start(): number {
    return this.segments[0]!
  }
  /** Bytes in this log so far. */
  get length(): number {
    return this.here.written
  }

  /** Write one group. Either all of it is there afterwards, or the log is as before and this throws. */
  append(parts: readonly Int32Array[]): void {
    const before = this.here
    try {
      for (const words of parts) this.put(words)
      this.writeChunk(ChunkFlag.LAST)
    } catch (error) {
      for (const segment of this.segments.splice(before.segments)) this.space.freeSegment(segment)
      this.here = before
      this.used = 0
      throw error
    }
  }

  private put(words: Int32Array): void {
    for (let i = 0; i < words.length; ) {
      let room = (SEGMENT - this.here.at - CHUNK_HEADER) >> 2
      if (room < LEAST_ROOM >> 2 && this.used === 0) {
        this.moveOn()
        room = (SEGMENT - CHUNK_HEADER) >> 2
      }
      const n = Math.min(words.length - i, room - this.used)
      if (n <= 0) {
        this.writeChunk(0)
        continue
      }
      this.words.set(words.subarray(i, i + n), CHUNK_WORDS + this.used)
      this.used += n
      i += n
    }
  }

  private moveOn(): void {
    this.here = { ...this.here, segment: this.here.next, next: 0, at: 0 }
  }

  private writeChunk(flags: number): void {
    if (this.here.next === 0) {
      const next = this.space.takeSegment()
      this.segments.push(next)
      this.here = { ...this.here, next, segments: this.segments.length }
    }
    const { segment, next, at, sequence, chain, written } = this.here
    const w = this.words
    w[Chunk.MAGIC] = CHUNK_MAGIC
    w[Chunk.MARK] = this.mark[0]
    w[Chunk.MARK + 1] = this.mark[1]
    w[Chunk.SEQUENCE] = sequence
    w[Chunk.BYTES] = this.used * 4
    w[Chunk.FLAGS] = flags
    w[Chunk.NEXT] = next
    w[Chunk.SUM] = 0
    const sum = checksum(w, 0, CHUNK_WORDS + this.used, chain)
    w[Chunk.SUM] = sum
    const length = CHUNK_HEADER + this.used * 4
    writeAll(this.space.file, this.chunk.subarray(0, length), segment * SEGMENT + at)
    this.here = { ...this.here, at: at + length, sequence: sequence + 1, chain: sum, written: written + length }
    this.used = 0
  }

  /**
   * Read a log from its first segment and hand every whole group to `apply`, as one run of words. A group that has
   * another after it was flushed before that one was begun. Nobody can say that of the last, so `isWhole` decides
   * whether the contents it names have arrived; if not, the log ends before it.
   */
  static open(file: DiskFile, space: Space, start: number, mark: Mark, apply: (words: Int32Array) => void, isWhole: (words: Int32Array) => boolean): SegmentLog | undefined {
    const reader = new Reader(file, mark, start)
    let last: { words: Int32Array; before: Position } | undefined
    for (;;) {
      const before = reader.here
      const words = reader.group()
      if (!words) {
        reader.here = before
        break
      }
      if (last) apply(last.words)
      last = { words, before }
    }
    if (!last) return undefined
    if (isWhole(last.words)) apply(last.words)
    else reader.here = last.before
    const segments = reader.segments.slice(0, reader.here.segments)
    for (const segment of segments) space.markLog(segment)
    return new SegmentLog(space, mark, segments, reader.here)
  }
}

class Reader {
  here: Position
  readonly segments: number[]
  /** The segment in `bytes`. */
  private held = -1
  private bytes = new Uint8Array(0)
  constructor(
    private readonly file: DiskFile,
    private readonly mark: Mark,
    start: number,
  ) {
    this.segments = [start]
    this.here = { segment: start, next: 0, at: 0, sequence: 1, chain: mark[0], written: 0, segments: 1 }
  }

  /** The words of the next whole group. */
  group(): Int32Array | undefined {
    const parts: Int32Array[] = []
    for (;;) {
      const chunk = this.chunk() ?? this.chunkInNext()
      if (!chunk) return undefined
      parts.push(chunk.body)
      if (chunk.last) break
    }
    if (parts.length === 1) return parts[0]!
    const all = new Int32Array(parts.reduce((sum, part) => sum + part.length, 0))
    let at = 0
    for (const part of parts) {
      all.set(part, at)
      at += part.length
    }
    return all
  }

  private chunkInNext(): { body: Int32Array; last: boolean } | undefined {
    const { next } = this.here
    if (next === 0) return undefined
    const before = this.here
    this.here = { ...before, segment: next, next: 0, at: 0 }
    const chunk = this.chunk()
    if (!chunk) this.here = before
    return chunk
  }

  private chunk(): { body: Int32Array; last: boolean } | undefined {
    const { segment, at, sequence, chain, written } = this.here
    if (at + CHUNK_HEADER > SEGMENT) return undefined
    // A whole segment at once: a log of many small commits has thousands of chunks, and each call costs 42 µs in Firefox.
    if (this.held !== segment) {
      this.bytes = new Uint8Array(SEGMENT)
      this.file.read(this.bytes, { at: segment * SEGMENT })
      this.held = segment
    }
    const head = new Int32Array(this.bytes.buffer, at, CHUNK_WORDS)
    const bytes = head[Chunk.BYTES]!
    const known = head[Chunk.MAGIC] === CHUNK_MAGIC && head[Chunk.MARK] === this.mark[0] && head[Chunk.MARK + 1] === this.mark[1] && head[Chunk.SEQUENCE] === sequence
    if (!known || bytes < 0 || at + CHUNK_HEADER + bytes > SEGMENT) return undefined
    const words = new Int32Array(this.bytes.buffer, at, CHUNK_WORDS + (bytes >> 2))
    const wanted = words[Chunk.SUM]!
    words[Chunk.SUM] = 0
    const found = checksum(words, 0, words.length, chain)
    words[Chunk.SUM] = wanted
    if (found !== wanted) return undefined
    const next = head[Chunk.NEXT]!
    if (this.here.next === 0) this.segments.splice(this.here.segments, Infinity, next)
    this.here = { segment, next, at: at + CHUNK_HEADER + bytes, sequence: sequence + 1, chain: wanted, written: written + CHUNK_HEADER + bytes, segments: this.segments.length }
    return { body: words.subarray(CHUNK_WORDS), last: (head[Chunk.FLAGS]! & ChunkFlag.LAST) !== 0 }
  }
}

// ---- Which log counts ----

const ROOT_MAGIC = 0x544f_4f52
const Root = { MAGIC: 0, GENERATION: 1, START: 2, MARK: 3, BASE: 5, SUM: 6, WORDS: 7 } as const
export interface RootRecord {
  readonly generation: number
  /** The log's first segment. */
  readonly start: number
  readonly mark: Mark
  /** Bytes the log had when it took over: about what all names and metadata need. */
  readonly base: number
}

/** The first two blocks take turns, so the one before is whole while the other is written. A record fits in one sector. */
export function writeRoot(file: DiskFile, root: RootRecord): void {
  const words = new Int32Array(Root.WORDS)
  words.set([ROOT_MAGIC, root.generation, root.start, root.mark[0], root.mark[1], root.base])
  words[Root.SUM] = checksum(words, 0, Root.SUM, ROOT_MAGIC)
  writeAll(file, new Uint8Array(words.buffer), (root.generation & 1) * PAGE)
}

/** Newest first. Empty for a file that never had a commit. */
export function readRoots(file: DiskFile): RootRecord[] {
  const roots: RootRecord[] = []
  let untouched = true
  for (const at of [0, PAGE]) {
    const words = new Int32Array(Root.WORDS)
    file.read(new Uint8Array(words.buffer), { at })
    untouched &&= words.every((word) => word === 0)
    const whole = words[Root.MAGIC] === ROOT_MAGIC && words[Root.SUM] === checksum(words, 0, Root.SUM, ROOT_MAGIC)
    if (whole) roots.push({ generation: words[Root.GENERATION]!, start: words[Root.START]!, mark: [words[Root.MARK]!, words[Root.MARK + 1]!], base: words[Root.BASE]! })
  }
  if (roots.length === 0 && !untouched) throw new Error("this volume's first blocks are damaged")
  return roots.sort((a, b) => b.generation - a.generation)
}
