import type { LogFile } from "../src/shared/log-file.ts"

const SECTOR = 512
/** A file that can crash: any of the sectors written since the last flush may be lost. */
export class MemoryFile implements LogFile {
  data = new Uint8Array(0)
  private safe = new Uint8Array(0)
  private readonly pending = new Set<number>()
  flushes = 0

  read(into: Uint8Array, { at }: { at: number }): number {
    const part = this.data.subarray(at, at + into.length)
    into.set(part)
    return part.length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (at + from.length > this.data.length) {
      const larger = new Uint8Array(at + from.length)
      larger.set(this.data)
      this.data = larger
    }
    this.data.set(from, at)
    for (let s = Math.floor(at / SECTOR); s * SECTOR < at + from.length; s++) this.pending.add(s)
    return from.length
  }
  flush(): void {
    this.safe = this.data.slice()
    this.pending.clear()
    this.flushes++
  }
  getSize(): number {
    return this.data.length
  }
  truncate(size: number): void {
    this.data = this.data.slice(0, size)
  }
  /** What a new page could find. `keep` says which unflushed sectors made it. */
  crashed(keep: (sector: number) => boolean): MemoryFile {
    const after = new MemoryFile()
    after.data = new Uint8Array(this.data.length)
    after.data.set(this.safe)
    for (const s of this.pending) if (keep(s)) after.data.set(this.data.subarray(s * SECTOR, (s + 1) * SECTOR), s * SECTOR)
    after.safe = after.data.slice()
    return after
  }
}
