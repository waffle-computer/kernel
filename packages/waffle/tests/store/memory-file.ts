import type { DiskFile } from "../../store/disk/disk-file.ts"

/** What a disk writes whole or not at all. */
export const SECTOR = 512
/** Copies leave out the parts of this size that nobody has written to. A small volume has megabytes of them. */
const PART = 1 << 16
/** A file that can crash: any of the sectors written since the last flush may be lost. */
export class MemoryFile implements DiskFile {
  private bytes = new Uint8Array(0)
  private safe = new Uint8Array(0)
  /** The next flush copies everything and not only what `write` has changed. */
  private isAllNew = false
  /** The parts that may have something in them. */
  private readonly used = new Set<number>()
  private readonly pending = new Set<number>()
  /** Sectors that the system takes for saved, although the disk has what it had before. */
  private readonly forgotten = new Set<number>()
  flushes = 0
  /** Bytes the browser lets this file have, as a quota does. */
  limit = Infinity
  /** The machine's own disk is full: the file's length says nothing about that, only a write does. */
  isDiskFull = false

  /** A new file, or a copy of `start` with all of it on the disk. */
  constructor(start?: MemoryFile) {
    if (!start) return
    const { bytes, used } = start
    this.bytes = copyOf(bytes, bytes.length, used)
    this.safe = this.bytes
    for (const part of used) this.used.add(part)
  }

  /** For a test that looks at the bytes, or damages them. */
  get data(): Uint8Array<ArrayBuffer> {
    this.separate()
    this.isAllNew = true
    this.use(0, this.bytes.length)
    return this.bytes
  }
  set data(bytes) {
    this.isAllNew = true
    this.bytes = bytes
    this.use(0, bytes.length)
  }
  /** What a crash has left is one array until somebody changes the file. */
  private separate(): void {
    if (this.bytes === this.safe) this.bytes = copyOf(this.bytes, this.bytes.length, this.used)
  }
  /** A copy of these bytes, or of as many as there are. */
  bytesAt(at: number, length: number): Uint8Array {
    return this.bytes.slice(at, at + length)
  }
  private use(from: number, to: number): void {
    for (let part = Math.floor(from / PART); part * PART < to; part++) this.used.add(part)
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.bytes.subarray(at, at + into.length)
    into.set(part)
    return part.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (this.isDiskFull) throw new DOMException("no space left on device", "QuotaExceededError")
    if (at + from.length > this.bytes.length) this.truncate(at + from.length)
    this.separate()
    this.bytes.set(from, at)
    this.use(at, at + from.length)
    for (let s = Math.floor(at / SECTOR); s * SECTOR < at + from.length; s++) {
      this.pending.add(s)
      this.forgotten.delete(s)
    }
    return from.length
  }
  flush(): void {
    if (this.isAllNew) this.saveAll()
    else this.savePending()
    this.isAllNew = false
    this.pending.clear()
    this.flushes++
  }
  private savePending(): void {
    const { length } = this.bytes
    if (this.safe.length < length) this.safe = copyOf(this.safe, length, this.used)
    for (const s of this.pending) this.safe.set(sectorOf(this.bytes, s), s * SECTOR)
  }
  private saveAll(): void {
    const { safe } = this
    this.safe = copyOf(this.bytes, this.bytes.length, this.used)
    for (const s of this.forgotten)
      this.safe
        .fill(0, s * SECTOR, (s + 1) * SECTOR)
        .set(sectorOf(safe, s), Math.min(s * SECTOR, this.safe.length))
  }
  /** From now on as if everything written so far were on the disk, although it is not. No later flush makes up for it. */
  forget(): void {
    for (const s of this.pending) this.forgotten.add(s)
    this.pending.clear()
  }
  getSize(): number {
    return this.bytes.length
  }
  truncate(size: number): void {
    if (size > this.limit && size > this.bytes.length)
      throw new DOMException("no more room", "QuotaExceededError")
    // What is cut off is gone, also when the file gets longer again before the next flush.
    if (size < this.bytes.length) this.isAllNew = true
    this.bytes = copyOf(this.bytes, size, this.used)
  }
  close(): void {}
  /** What a new page could find. `keep` says which unflushed sectors made it, `keepsSize` whether the calls of `truncate` did. */
  crashed(keep: (sector: number) => boolean, keepsSize = true): MemoryFile {
    const after = new MemoryFile()
    const kept = Array.from(this.pending).filter((s) => s * SECTOR < this.bytes.length && keep(s))
    const end = kept.reduce((most, s) => Math.max(most, (s + 1) * SECTOR), this.safe.length)
    const bytes = copyOf(this.safe, keepsSize ? this.bytes.length : end, this.used)
    for (const s of kept) bytes.set(sectorOf(this.bytes, s), s * SECTOR)
    after.limit = this.limit
    after.bytes = bytes
    after.safe = bytes
    for (const part of this.used) after.used.add(part)
    return after
  }
}
const sectorOf = (bytes: Uint8Array, sector: number): Uint8Array =>
  bytes.subarray(sector * SECTOR, (sector + 1) * SECTOR)
function copyOf(
  bytes: Uint8Array,
  size: number,
  used: ReadonlySet<number>,
): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(size)
  for (const part of used) {
    const from = part * PART
    if (from < size) copy.set(bytes.subarray(from, Math.min(from + PART, size)), from)
  }
  return copy
}
