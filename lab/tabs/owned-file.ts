/**
 * The volume's file with the mark of who wrote it last. The mark goes to disk before the first change of a new owner,
 * without a flush of its own: only a tab of the same running system ever compares it, and that one reads what was written,
 * flushed or not. After a crash of the system there is no such tab.
 */
import type { DiskFile } from "../files/src/shared/space.ts"

export interface Handle extends DiskFile {
  close(): void
}
/** In the first block, behind the root record, where the format has nothing. **disk** will give it a proper place. */
const MARK_AT = 2048
const MARK_WORDS = 4
const newMark = (): Int32Array => crypto.getRandomValues(new Int32Array(MARK_WORDS))
const isSame = (a: Int32Array, b: Int32Array): boolean => a.every((word, i) => word === b[i])

function readMark(handle: Handle): Int32Array {
  const mark = new Int32Array(MARK_WORDS)
  handle.read(new Uint8Array(mark.buffer), { at: MARK_AT })
  return mark
}

export class OwnedFile implements DiskFile {
  private readonly own = newMark()
  /** What must be there when the file is opened again. */
  private last: Int32Array
  private hasWritten = false
  constructor(private handle: Handle) {
    this.last = readMark(handle)
  }

  /** Go on with a new handle. False if somebody else has written since. */
  goOnWith(handle: Handle): boolean {
    this.handle = handle
    return isSame(readMark(handle), this.last)
  }

  read(into: Uint8Array, options: { at: number }): number {
    return this.handle.read(into, options)
  }
  write(from: Uint8Array, options: { at: number }): number {
    if (!this.hasWritten) {
      this.handle.write(new Uint8Array(this.own.buffer), { at: MARK_AT })
      this.last = this.own
      this.hasWritten = true
    }
    return this.handle.write(from, options)
  }
  flush(): void {
    this.handle.flush()
  }
  getSize(): number {
    return this.handle.getSize()
  }
  truncate(size: number): void {
    this.handle.truncate(size)
  }
}
