import { HandleLost } from "../../store/disk/disk-file.ts"
import type { OpenFile } from "../../store/disk/disk-loop.ts"
import type { SiteSign } from "../../store/disk/site-sign.ts"
import type { MemoryFile } from "./memory-file.ts"

/** An open file whose handle ends at chosen calls, as WebKit's does when its network process restarts. */
export class EndingFile implements OpenFile {
  isLost = false
  calls = 0
  reopened = 0
  /** The site's data was cleared, and the handle does not notice. */
  isCleared = false
  flushes = 0
  /** Flushes that end the handle, and after which the system takes what was not flushed for saved, as Linux does. */
  failsAt: (flush: number) => boolean = () => false
  /** A place that the disk cannot read, and how often that is so. */
  unreadable = -1
  unreadableTimes = Infinity
  /** The browser's storage has restarted, and until this thread has been back in its event loop, that looks like a full disk. */
  saysFull = false
  /** The device answers every write with an error. */
  isBroken = false
  /** What happens while the file is closed. */
  onReopen: () => void = () => {}
  /** The call at which it ends still reaches the file. */
  endsLate = false
  /** What was written through a handle that ended is not on disk, and no flush through the next one brings it there. */
  forgets = false
  /** Until it ends, everything is as in an earlier run that has looked at it already. */
  isRepeat = false
  /** The browser still has something to say. */
  owed: Promise<void> | undefined
  /** Tells of a clear in place of `isCleared`. */
  sign: SiteSign | undefined
  constructor(
    readonly memory: MemoryFile,
    private readonly endsAt: (call: number) => boolean = () => false,
  ) {}
  get isNew(): boolean {
    return !this.isRepeat || this.isLost || this.reopened > 0
  }
  private call<T>(work: () => T): T {
    if (!this.isLost && this.endsAt(++this.calls)) {
      if (this.endsLate) work()
      if (this.forgets) this.memory.forget()
      this.isLost = true
    }
    if (this.isLost) throw new HandleLost("ended")
    return work()
  }
  read(into: Uint8Array, options: { at: number }): number {
    const isThere = options.at <= this.unreadable && this.unreadable < options.at + into.length
    if (isThere && this.unreadableTimes-- > 0) this.isLost = true
    return this.call(() => this.memory.read(into, options))
  }
  write(from: Uint8Array, options: { at: number }): number {
    if (this.isBroken) throw new Error("the device failed")
    return this.call(() => this.memory.write(from, options))
  }
  flush(): void {
    if (!this.isLost && this.failsAt(++this.flushes)) {
      this.memory.forget()
      this.isLost = true
    }
    this.call(() => this.memory.flush())
  }
  getSize(): number {
    return this.call(() => this.memory.getSize())
  }
  truncate(size: number): void {
    if (this.saysFull) throw new DOMException("no more room", "QuotaExceededError")
    this.call(() => this.memory.truncate(size))
  }
  close(): void {
    this.isLost = true
  }
  get looking(): Promise<void> | undefined {
    return this.owed ?? this.sign?.looking
  }
  async isSiteKept(): Promise<boolean> {
    return this.sign?.isKept() ?? !this.isCleared
  }
  async isCurrent(): Promise<boolean> {
    if (this.saysFull) this.isLost = true
    this.saysFull = false
    return !this.isCleared && !this.isLost
  }
  async reopen(): Promise<boolean> {
    if (this.isCleared) return false
    this.onReopen()
    this.isLost = false
    this.reopened++
    return true
  }
}
