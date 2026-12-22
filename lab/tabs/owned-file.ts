/**
 * The volume's file with the mark of who wrote it last. The mark goes to disk before the first change after every
 * opening, without a flush of its own: only a tab of the same running system ever compares it, and that one reads what was written,
 * flushed or not. After a crash of the system there is no such tab.
 */
import type { DiskFile } from "../files/src/shared/space.ts"

export interface Handle extends DiskFile {
  close(): void
}
/** In the first block, behind the root record, where the format has nothing. **disk** will give it a proper place. */
const MARK_AT = 2048
const MARK_WORDS = 4
const newMark = (): Int32Array<ArrayBuffer> => crypto.getRandomValues(new Int32Array(MARK_WORDS))
const isSame = (a: Int32Array, b: Int32Array): boolean => a.every((word, i) => word === b[i])

function readMark(handle: Handle): Int32Array {
  const mark = new Int32Array(MARK_WORDS)
  handle.read(new Uint8Array(mark.buffer), { at: MARK_AT })
  return mark
}

export class OwnedFile implements DiskFile {
  /** Marks that say nobody else has written. There are two only while a write of a new one has not returned. */
  private known: readonly Int32Array[]
  /** Since the file was opened the last time. */
  private isMarked = false
  constructor(private handle: Handle) {
    this.known = [readMark(handle)]
  }

  /** Go on with a new handle. False if somebody else has written since. */
  goOnWith(handle: Handle): boolean {
    this.handle = handle
    const found = readMark(handle)
    if (!this.known.some((mark) => isSame(mark, found))) return false
    this.known = [found]
    this.isMarked = false
    return true
  }

  read(into: Uint8Array, options: { at: number }): number {
    return this.handle.read(into, options)
  }
  write(from: Uint8Array, options: { at: number }): number {
    if (!this.isMarked) this.mark()
    return this.handle.write(from, options)
  }
  /**
   * A new one after every opening, also when nobody else has written. Otherwise a tab that only looked meanwhile knows the old
   * one, takes the file for unchanged when it comes back, and writes over what was saved in between.
   */
  private mark(): void {
    const mark = newMark()
    this.known = this.known.concat(mark)
    this.handle.write(new Uint8Array(mark.buffer), { at: MARK_AT })
    this.known = [mark]
    this.isMarked = true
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
