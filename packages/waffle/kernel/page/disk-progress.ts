/** Tells the page that the disk takes the last save, piece by piece, so that it waits for a slow disk and not for one that hangs. */
import type { OpenFile } from "../../store/disk/disk-loop.ts"
import { DiskHold, Head } from "../core.ts"

/** So often is enough: the page waits for seconds. */
const TELL_EVERY_MS = 100

/** Tells while the page waits for the file, and only then. */
export function progressTeller(w: Int32Array, tell: () => void): () => void {
  let last = -Infinity
  return () => {
    if (Atomics.load(w, Head.DISK_HOLD) !== DiskHold.LET_GO) return
    const now = performance.now()
    if (now - last < TELL_EVERY_MS) return
    last = now
    tell()
  }
}
/** The same file, and `onMoved` after each call that the device has finished. */
export class ToldFile implements OpenFile {
  constructor(
    private readonly file: OpenFile,
    private readonly onMoved: () => void,
  ) {}
  get isLost(): boolean {
    return this.file.isLost
  }
  read(into: Uint8Array, options: { at: number }): number {
    const count = this.file.read(into, options)
    this.onMoved()
    return count
  }
  write(from: Uint8Array, options: { at: number }): number {
    const count = this.file.write(from, options)
    this.onMoved()
    return count
  }
  flush(): void {
    this.file.flush()
    this.onMoved()
  }
  truncate(size: number): void {
    this.file.truncate(size)
    this.onMoved()
  }
  getSize(): number {
    return this.file.getSize()
  }
  close(): void {
    this.file.close()
  }
  isCurrent(): Promise<boolean> {
    return this.file.isCurrent()
  }
  reopen(): Promise<boolean> {
    return this.file.reopen()
  }
  async bytesLeft(): Promise<number | undefined> {
    return this.file.bytesLeft?.()
  }
}
