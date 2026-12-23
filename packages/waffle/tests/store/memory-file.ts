import type { DiskFile } from "../../store/disk/disk-file.ts"

/** What a disk writes whole or not at all. */
export const SECTOR = 512
/** A file that can crash: any of the sectors written since the last flush may be lost. */
export class MemoryFile implements DiskFile {
  data = new Uint8Array(0)
  private safe = new Uint8Array(0)
  private readonly pending = new Set<number>()
  /** Sectors that the system takes for saved, although the disk has what it had before. */
  private readonly forgotten = new Set<number>()
  flushes = 0
  /** Bytes the browser lets this file have, as a quota does. */
  limit = Infinity
  /** The machine's own disk is full: the file's length says nothing about that, only a write does. */
  isDiskFull = false

  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.data.subarray(at, at + into.length)
    into.set(part)
    return part.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (this.isDiskFull) throw new DOMException("no space left on device", "QuotaExceededError")
    if (at + from.length > this.data.length) this.truncate(at + from.length)
    this.data.set(from, at)
    for (let s = Math.floor(at / SECTOR); s * SECTOR < at + from.length; s++) {
      this.pending.add(s)
      this.forgotten.delete(s)
    }
    return from.length
  }
  flush(): void {
    const { safe } = this
    this.safe = this.data.slice()
    for (const s of this.forgotten)
      this.safe
        .fill(0, s * SECTOR, (s + 1) * SECTOR)
        .set(safe.subarray(s * SECTOR, (s + 1) * SECTOR), Math.min(s * SECTOR, this.safe.length))
    this.pending.clear()
    this.flushes++
  }
  /** From now on as if everything written so far were on the disk, although it is not. No later flush makes up for it. */
  forget(): void {
    for (const s of this.pending) this.forgotten.add(s)
    this.pending.clear()
  }
  getSize(): number {
    return this.data.length
  }
  truncate(size: number): void {
    if (size > this.limit && size > this.data.length)
      throw new DOMException("no more room", "QuotaExceededError")
    const other = new Uint8Array(size)
    other.set(this.data.subarray(0, size))
    this.data = other
  }
  close(): void {}
  /** What a new page could find. `keep` says which unflushed sectors made it, `keepsSize` whether the calls of `truncate` did. */
  crashed(keep: (sector: number) => boolean, keepsSize = true): MemoryFile {
    const after = new MemoryFile()
    const kept = Array.from(this.pending).filter((s) => s * SECTOR < this.data.length && keep(s))
    const end = kept.reduce((most, s) => Math.max(most, (s + 1) * SECTOR), this.safe.length)
    after.data = new Uint8Array(keepsSize ? this.data.length : end)
    after.data.set(this.safe.subarray(0, after.data.length))
    after.limit = this.limit
    for (const s of kept)
      after.data.set(this.data.subarray(s * SECTOR, (s + 1) * SECTOR), s * SECTOR)
    after.safe = after.data.slice()
    return after
  }
}
