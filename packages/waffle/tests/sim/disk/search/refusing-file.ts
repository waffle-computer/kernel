import { HandleLost } from "../../../../store/disk/disk-file.ts"
import type { OpenFile } from "../../../../store/disk/disk-loop.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { isLog } from "../../../store/recorder.ts"

/** The volume's file as one tab has it open, on a disk that does not do all it is told. */
export class RefusingFile implements OpenFile {
  isLost = false
  /** There is no room for any write. */
  isRefusing = false
  /** The file ends right after the log's next write, all of which arrives. */
  endsAfterLog = false
  /** After a flush has returned, and before whoever asked for it goes on. */
  flushed = (): void => {}
  constructor(private readonly medium: MemoryFile) {}

  private assertOpen(): void {
    if (this.isLost) throw new HandleLost("closed")
  }
  read(into: Uint8Array, options: { at: number }): number {
    this.assertOpen()
    return this.medium.read(into, options)
  }
  write(from: Uint8Array, options: { at: number }): number {
    this.assertOpen()
    if (this.isRefusing) throw new DOMException("no more room", "QuotaExceededError")
    const wrote = this.medium.write(from, options)
    if (!this.endsAfterLog || !isLog({ at: options.at, bytes: from.slice() })) return wrote
    this.endsAfterLog = false
    this.isLost = true
    throw new HandleLost("the browser")
  }
  flush(): void {
    this.assertOpen()
    this.medium.flush()
    this.flushed()
  }
  getSize(): number {
    this.assertOpen()
    return this.medium.getSize()
  }
  truncate(size: number): void {
    this.assertOpen()
    this.medium.truncate(size)
  }
  close(): void {
    this.isLost = true
  }
  async isSiteKept(): Promise<boolean> {
    return true
  }
  async isCurrent(): Promise<boolean> {
    return !this.isLost
  }
  async reopen(): Promise<boolean> {
    this.isLost = false
    return true
  }
}
