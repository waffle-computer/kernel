/** Tells the page that the disk takes the last save, piece by piece, so that it waits for a slow disk and not for one that hangs. */
import { HandleLost } from "../../store/disk/disk-file.ts"
import type { OpenFile } from "../../store/disk/disk-loop.ts"
import { isLetGo } from "../../store/disk/disk-hold.ts"
import type { TableOwner } from "../core/host/table-owner.ts"
import { Doing } from "../tables/layout.ts"
import { TELL_EVERY_MS } from "./disk-messages.ts"

/** The page waits throughout an erasure (no shared store), and only during a last save otherwise. */
export function progressTeller(w: Int32Array | undefined, tell: () => void): () => void {
  let last = -Infinity
  return () => {
    if (w && !isLetGo(w)) return
    const now = performance.now()
    if (now - last < TELL_EVERY_MS) return
    last = now
    tell()
  }
}
/** The same file, and `onMoved` after each call that the device has finished. One that refuses has not hung either. */
export class ToldFile implements OpenFile {
  /** Why the device could not read something. The store takes that for damage, and then the next start may still find it whole. */
  unread: { readonly error: unknown } | undefined
  constructor(
    protected readonly file: OpenFile,
    private readonly onMoved: () => void,
    private readonly kernel?: Pick<TableOwner, "doing">,
  ) {}
  get isLost(): boolean {
    return this.file.isLost
  }
  get wasStopped(): boolean {
    return this.file.wasStopped ?? false
  }
  get looking(): Promise<void> | undefined {
    return this.file.looking
  }
  get signComing(): Promise<void> | undefined {
    return this.file.signComing
  }
  read(into: Uint8Array, options: { at: number }): number {
    return this.finished(Doing.Load, () => this.readNow(into, options))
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
    return this.finished(Doing.Write, () => this.file.write(from, options))
  }
  flush(): void {
    this.finished(Doing.Flush, () => this.file.flush())
  }
  truncate(size: number): void {
    this.finished(Doing.Write, () => this.file.truncate(size))
  }
  private finished<T>(doing: Doing, call: () => T): T {
    // A call can already be in progress when the page asks for its last save.
    const before = this.kernel?.doing(doing) ?? Doing.Other
    try {
      return call()
    } finally {
      this.kernel?.doing(before)
      this.onMoved()
    }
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
  reopen(signal?: AbortSignal): Promise<boolean> {
    return this.file.reopen(signal)
  }
  async bytesLeft(): Promise<number | undefined> {
    return this.file.bytesLeft?.()
  }
}
