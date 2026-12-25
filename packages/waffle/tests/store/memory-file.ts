import type { DiskFile } from "../../store/disk/disk-file.ts"

/** What a disk writes whole or not at all. */
export const SECTOR = 512
/** Only parts of this size that somebody has written to take memory. A small volume has megabytes of others. */
const PART = 1 << 16

/** Bytes of any number, where most of them are 0. A copy shares all parts, until one of the two changes one. */
class Bytes {
  private readonly parts = new Map<number, Uint8Array<ArrayBuffer>>()
  /** Those that no copy has. */
  private readonly own = new Set<number>()
  /** Somebody outside may change the bytes, see `inOne`. No copy can share them then. */
  private isLent = false
  constructor(public size = 0) {}

  read(into: Uint8Array, at: number): number {
    const length = Math.max(0, Math.min(into.length, this.size - at))
    const end = at + length
    into.fill(0, 0, length)
    for (let next = at; next < end;) {
      const i = Math.floor(next / PART)
      const to = Math.min(end, (i + 1) * PART)
      const part = this.parts.get(i)
      if (part) into.set(part.subarray(next - i * PART, to - i * PART), next - at)
      next = to
    }
    return length
  }
  /** What doesn't fit into the size is left out. */
  write(from: Uint8Array, at: number): void {
    const end = Math.min(at + from.length, this.size)
    for (let next = at; next < end;) {
      const i = Math.floor(next / PART)
      const to = Math.min(end, (i + 1) * PART)
      this.part(i).set(from.subarray(next - at, to - at), next - i * PART)
      next = to
    }
  }
  /** To be changed. */
  private part(i: number): Uint8Array {
    const known = this.parts.get(i)
    if (known && this.own.has(i)) return known
    const part = known?.slice() ?? new Uint8Array(PART)
    this.keep(i, part)
    return part
  }
  private keep(i: number, part: Uint8Array<ArrayBuffer>): void {
    this.parts.set(i, part)
    this.own.add(i)
  }
  /** What is cut off is gone, also when it gets longer again. */
  resize(size: number): void {
    this.size = size
    for (const i of this.parts.keys()) {
      if (i * PART >= size) this.parts.delete(i)
      else if ((i + 1) * PART > size) this.part(i).fill(0, size - i * PART)
    }
  }
  copy(size = this.size): Bytes {
    const copy = new Bytes(this.size)
    if (this.isLent) for (const [i, part] of this.parts) copy.keep(i, part.slice())
    else this.share(copy)
    if (size !== this.size) copy.resize(size)
    return copy
  }
  private share(copy: Bytes): void {
    for (const [i, part] of this.parts) copy.parts.set(i, part)
    this.own.clear()
  }
  /** All in one array, which is what `read` and `write` use from now on, until the size changes. */
  inOne(): Uint8Array<ArrayBuffer> {
    const all = new Uint8Array(Math.ceil(this.size / PART) * PART)
    this.read(all, 0)
    for (let i = 0; i * PART < this.size; i++) this.keep(i, all.subarray(i * PART, (i + 1) * PART))
    this.isLent = true
    return all.subarray(0, this.size)
  }
}

/** A file that can crash: any of the sectors written since the last flush may be lost. */
export class MemoryFile implements DiskFile {
  private bytes = new Bytes()
  private safe = new Bytes()
  /** The next flush copies everything and not only what `write` has changed. */
  private isAllNew = false
  private readonly pending = new Set<number>()
  /** Sectors that the system takes for saved, although the disk has what it had before. */
  private readonly forgotten = new Set<number>()
  flushes = 0
  /** Whoever waits for something that never comes flushes without end. After so many the test fails, before its memory is used up. */
  protected readonly flushesMost: number = 100_000
  /** Bytes the browser lets this file have, as a quota does. */
  limit = Infinity
  /** The machine's own disk is full: the file's length says nothing about that, only a write does. */
  isDiskFull = false

  /** A new file, or a copy of `start` with all of it on the disk. */
  constructor(start?: MemoryFile) {
    if (start) this.bytes = this.safe = start.bytes.copy()
  }

  /** For a test that looks at the bytes, or damages them. */
  get data(): Uint8Array<ArrayBuffer> {
    this.separate()
    this.isAllNew = true
    return this.bytes.inOne()
  }
  /** What a crash has left is there once until somebody changes the file. */
  private separate(): void {
    if (this.bytes === this.safe) this.bytes = this.bytes.copy()
  }
  /** A copy of these bytes, or of as many as there are. */
  bytesAt(at: number, length: number): Uint8Array {
    const into = new Uint8Array(length)
    return into.subarray(0, this.bytes.read(into, at))
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    return this.bytes.read(into, at)
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (this.isDiskFull) throw new DOMException("no space left on device", "QuotaExceededError")
    if (at + from.length > this.bytes.size) this.truncate(at + from.length)
    this.separate()
    this.bytes.write(from, at)
    for (let s = Math.floor(at / SECTOR); s * SECTOR < at + from.length; s++) {
      this.pending.add(s)
      this.forgotten.delete(s)
    }
    return from.length
  }
  flush(): void {
    if (this.flushes >= this.flushesMost)
      throw new Error(`${this.flushes} flushes, and still no end`)
    if (this.isAllNew) this.saveAll()
    else this.savePending()
    this.isAllNew = false
    this.pending.clear()
    this.flushes++
  }
  private savePending(): void {
    this.safe.size = Math.max(this.safe.size, this.bytes.size)
    for (const s of this.pending) this.safe.write(this.sector(s), s * SECTOR)
  }
  private saveAll(): void {
    const { safe } = this
    this.safe = this.bytes.copy()
    for (const s of this.forgotten) {
      const before = new Uint8Array(SECTOR)
      safe.read(before, s * SECTOR)
      this.safe.write(before, s * SECTOR)
    }
  }
  private sector(s: number): Uint8Array {
    return this.bytesAt(s * SECTOR, SECTOR)
  }
  /** From now on as if everything written so far were on the disk, although it is not. No later flush makes up for it. */
  forget(): void {
    for (const s of this.pending) this.forgotten.add(s)
    this.pending.clear()
  }
  getSize(): number {
    return this.bytes.size
  }
  truncate(size: number): void {
    if (size > this.limit && size > this.bytes.size)
      throw new DOMException("no more room", "QuotaExceededError")
    this.separate()
    if (size < this.bytes.size) this.isAllNew = true
    this.bytes.resize(size)
  }
  close(): void {}
  /** What a new page could find. `keep` says which unflushed sectors made it, `keepsSize` whether the calls of `truncate` did. */
  crashed(keep: (sector: number) => boolean, keepsSize = true): MemoryFile {
    const kept = Array.from(this.pending).filter((s) => s * SECTOR < this.bytes.size && keep(s))
    const end = kept.reduce((most, s) => Math.max(most, (s + 1) * SECTOR), this.safe.size)
    const bytes = this.safe.copy(keepsSize ? this.bytes.size : end)
    for (const s of kept) bytes.write(this.sector(s), s * SECTOR)
    const after = new MemoryFile()
    after.limit = this.limit
    after.bytes = after.safe = bytes
    return after
  }
}
