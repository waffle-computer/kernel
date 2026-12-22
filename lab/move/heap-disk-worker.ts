/// <reference lib="webworker" />
/**
 * The disk Worker of a file system that is only in memory, like today's `/tmp` or a runtime without a persistent root.
 * The volume's "file" is ordinary memory of this Worker, so it can grow, and nothing shared has to.
 */
import type { DiskFile } from "../files/src/shared/disk-file.ts"
import { runDisk } from "../files/src/shared/disk-loop.ts"
import { type Layout, PAGE } from "../files/src/shared/layout.ts"
import { openVolume } from "../files/src/shared/volume.ts"
import { Kernel } from "../combined/kernel/kernel.ts"
import { DISK_OWNER } from "../combined/kernel/layout.ts"
import { bufferOf } from "../combined/kernel/memory.ts"

const CHUNK = 256 * PAGE
export class HeapFile implements DiskFile {
  private readonly chunks: (Uint8Array | undefined)[] = []
  private size = 0
  constructor(private readonly limit = Infinity) {}

  /** Call `body` with each stretch of `length` bytes from `at` that lies in one chunk. */
  private each(length: number, at: number, body: (chunk: number, from: number, done: number, n: number) => void): void {
    for (let done = 0; done < length; ) {
      const from = (at + done) % CHUNK
      const n = Math.min(CHUNK - from, length - done)
      body(Math.floor((at + done) / CHUNK), from, done, n)
      done += n
    }
  }
  read(into: Uint8Array, { at }: { at: number }): number {
    const length = Math.max(0, Math.min(into.length, this.size - at))
    this.each(length, at, (chunk, from, done, n) => {
      const bytes = this.chunks[chunk]
      if (bytes) into.set(bytes.subarray(from, from + n), done)
      else into.fill(0, done, done + n)
    })
    return length
  }
  write(from: Uint8Array, { at }: { at: number }): number {
    if (at + from.length > this.size) this.truncate(at + from.length)
    this.each(from.length, at, (chunk, start, done, n) => (this.chunks[chunk] ??= new Uint8Array(CHUNK)).set(from.subarray(done, done + n), start))
    return from.length
  }
  flush(): void {}
  close(): void {}
  getSize(): number {
    return this.size
  }
  truncate(size: number): void {
    if (size > this.limit && size > this.size) throw new DOMException("no more room", "QuotaExceededError")
    this.chunks.length = Math.min(this.chunks.length, Math.ceil(size / CHUNK))
    this.size = size
  }
}

export interface HeapDiskSetup {
  readonly memory: WebAssembly.Memory
  readonly at: Layout
  readonly limit: number
}
if (!Bun.isMainThread) {
  addEventListener("message", ({ data }: MessageEvent<HeapDiskSetup>) => {
    const { memory, at, limit } = data
    const shared = bufferOf(memory)
    const kernel = new Kernel(memory, at, DISK_OWNER)
    const disk = openVolume(shared, at, DISK_OWNER + 1, new HeapFile(limit))
    disk.onAnswered = () => kernel.wakeDiskWaiters()
    postMessage("ready")
    runDisk(new Int32Array(shared, at.base * 4), at, DISK_OWNER + 1, disk)
  })
}
