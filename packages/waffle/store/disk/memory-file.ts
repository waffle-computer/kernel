/** The file of a volume that nothing saves, for a page without storage. It is in this Worker's own memory. */
import { isFailedAllocation } from "../../proc/intrinsics/allocation.ts"
import type { OpenFile } from "./disk-loop.ts"
import { SEGMENT } from "./space.ts"

/** Only parts that something was written to take memory. Each is a segment, so it goes as soon as the volume needs it no more. */
export class FileInMemory implements OpenFile {
  readonly isLost = false
  private readonly parts: (Uint8Array<ArrayBuffer> | undefined)[] = []
  private size = 0
  constructor(private readonly make = (bytes: number) => new Uint8Array(bytes)) {}

  /** Bytes that it takes now. */
  get used(): number {
    return this.parts.reduce((sum, part) => sum + (part?.length ?? 0), 0)
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    const length = Math.max(0, Math.min(into.length, this.size - at))
    for (let done = 0; done < length;) {
      const from = (at + done) % SEGMENT
      const count = Math.min(length - done, SEGMENT - from)
      const part = this.parts[Math.floor((at + done) / SEGMENT)]
      if (part) into.set(part.subarray(from, from + count), done)
      else into.fill(0, done, done + count)
      done += count
    }
    return length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    for (let done = 0; done < from.length;) {
      const to = (at + done) % SEGMENT
      const count = Math.min(from.length - done, SEGMENT - to)
      this.partAt(Math.floor((at + done) / SEGMENT)).set(from.subarray(done, done + count), to)
      done += count
    }
    this.size = Math.max(this.size, at + from.length)
    return from.length
  }
  private partAt(which: number): Uint8Array {
    try {
      return (this.parts[which] ??= this.make(SEGMENT))
    } catch (error) {
      if (!isFailedAllocation(error)) throw error
      // For the store that is a full disk: what is there stays.
      throw new DOMException("the browser has no more memory", "QuotaExceededError")
    }
  }
  vacate(at: number): void {
    const which = Math.floor(at / SEGMENT)
    // Now, and not when the engine finds time for it. Files would come and go faster than that, and the page grow.
    this.parts[which]?.buffer.transfer(0)
    this.parts[which] = undefined
  }
  /** The volume cuts off only what it has vacated. */
  truncate(size: number): void {
    this.size = size
  }
  getSize(): number {
    return this.size
  }
  flush(): void {}
  close(): void {}
  isSiteKept(): Promise<boolean> {
    return Promise.resolve(true)
  }
  isCurrent(): Promise<boolean> {
    return Promise.resolve(true)
  }
  reopen(): Promise<boolean> {
    return Promise.resolve(true)
  }
}
