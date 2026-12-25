/** Tells the page that the disk takes the last save, piece by piece, so that it waits for a slow disk and not for one that hangs. */
import { HandleLost } from "../../store/disk/disk-file.ts"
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
  /** Why the device could not read something. The store takes that for damage, and then the next start may still find it whole. */
  unread: { readonly error: unknown } | undefined
  constructor(
    protected readonly file: OpenFile,
    private readonly onMoved: () => void,
  ) {}
  get isLost(): boolean {
    return this.file.isLost
  }
  get looking(): Promise<void> | undefined {
    return this.file.looking
  }
  read(into: Uint8Array, options: { at: number }): number {
    const count = this.readNow(into, options)
    this.onMoved()
    return count
  }
  private readNow(into: Uint8Array, options: { at: number }): number {
    try {
      return this.file.read(into, options)
    } catch (error) {
      if (!(error instanceof HandleLost)) this.unread = { error }
      throw error
    }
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
  isSiteKept(): Promise<boolean> {
    return this.file.isSiteKept()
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
