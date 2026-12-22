import type { DiskFile } from "./disk-file.ts"

/**
 * The log of option 2, which was only ever measured, not mounted. Option 3 has `segment-log.ts`.
 *
 * An append-only file of chunks. A group of chunks is one commit: it counts only when every chunk up to the
 * one marked last is whole. Each chunk carries this log's random mark, so bytes of an older log that used
 * the same file are never taken for a commit.
 *
 * file header: magic, mark, mark, generation, checksum
 * chunk: magic, mark, mark, sequence, body bytes, flags, checksum of all that and the body, 0 | body
 */
const FILE_MAGIC = 0x4c46_4157
const CHUNK_MAGIC = 0x4b48_4357
const FILE_HEADER = 32
const CHUNK_WORDS = 8
const CHUNK_HEADER = CHUNK_WORDS * 4
export const CHUNK_BODY = 1 << 20
const ChunkFlag = { LAST: 1 } as const
const MIX = [0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f] as const

/** Four independent lanes over 32-bit words. Meant for torn and stale writes, not for attackers. */
export function checksum(words: Int32Array, from: number, to: number, seed: number): number {
  let a = seed + MIX[0] | 0
  let b = seed ^ MIX[1]
  let c = seed + MIX[2] | 0
  let d = seed ^ MIX[3]
  let i = from
  for (; i + 4 <= to; i += 4) {
    a = Math.imul(a ^ words[i]!, MIX[0])
    a = (a << 13) | (a >>> 19)
    b = Math.imul(b ^ words[i + 1]!, MIX[1])
    b = (b << 13) | (b >>> 19)
    c = Math.imul(c ^ words[i + 2]!, MIX[2])
    c = (c << 13) | (c >>> 19)
    d = Math.imul(d ^ words[i + 3]!, MIX[0])
    d = (d << 13) | (d >>> 19)
  }
  for (; i < to; i++) a = Math.imul(a ^ words[i]!, MIX[1]) ^ (a >>> 15)
  let h = (to - from) ^ a ^ Math.imul(b, 3) ^ Math.imul(c, 5) ^ Math.imul(d, 7)
  h = Math.imul(h ^ (h >>> 15), MIX[1])
  h = Math.imul(h ^ (h >>> 13), MIX[2])
  return h ^ (h >>> 16)
}

/** Writes groups. `body` calls hand it bytes; `finish` ends the group and flushes once. */
export class LogWriter {
  readonly chunk = new Uint8Array(CHUNK_HEADER + CHUNK_BODY)
  private readonly words = new Int32Array(this.chunk.buffer)
  private used = 0
  end = FILE_HEADER
  /** Milliseconds in write() and flush() since the last reset, for the report. */
  writeMs = 0
  flushMs = 0
  written = 0
  sequence = 1

  constructor(
    readonly file: DiskFile,
    readonly mark: readonly [number, number],
  ) {}

  /** Start an empty log over whatever the file holds. */
  static create(file: DiskFile, generation: number): LogWriter {
    const mark = crypto.getRandomValues(new Int32Array(2))
    const log = new LogWriter(file, [mark[0]!, mark[1]!])
    const header = new Int32Array(FILE_HEADER / 4)
    header.set([FILE_MAGIC, mark[0]!, mark[1]!, generation])
    header[4] = checksum(header, 0, 4, 0)
    file.write(new Uint8Array(header.buffer), { at: 0 })
    return log
  }

  /** Room for `bytes` next to each other, rounded up to words. Returns where to put them in `chunk`. */
  reserve(bytes: number): number {
    const length = (bytes + 3) & ~3
    if (this.used + length > CHUNK_BODY) this.writeChunk(0)
    const at = CHUNK_HEADER + this.used
    this.used += length
    if (length !== bytes) this.words[(at + length - 4) >> 2] = 0
    return at
  }

  /** Where in the file, in words, position `at` of the current chunk will be. */
  place(at: number): number {
    return (this.end + at) / 4
  }

  put(words: Int32Array, count: number): void {
    for (let i = 0; i < count; ) {
      const n = Math.min(count - i, 1024)
      this.words.set(words.subarray(i, i + n), this.reserve(n * 4) >> 2)
      i += n
    }
  }

  private writeChunk(flags: number): void {
    const w = this.words
    w[0] = CHUNK_MAGIC
    w[1] = this.mark[0]
    w[2] = this.mark[1]
    w[3] = this.sequence++
    w[4] = this.used
    w[5] = flags
    w[6] = 0
    w[7] = 0
    const length = CHUNK_HEADER + this.used
    w[6] = checksum(w, 0, length >> 2, this.mark[0])
    const started = performance.now()
    const wrote = this.file.write(this.chunk.subarray(0, length), { at: this.end })
    this.writeMs += performance.now() - started
    if (wrote !== length) throw new Error(`log write stopped at ${wrote} of ${length}`)
    this.end += length
    this.written += length
    this.used = 0
  }

  writeLast(): void {
    this.writeChunk(ChunkFlag.LAST)
  }

  flush(): void {
    const started = performance.now()
    this.file.flush()
    this.flushMs += performance.now() - started
  }
}
