import { MemoryFile } from "./memory-file.ts"

/** What becomes of the writes that a failing flush was for. */
export const Unflushed = { THERE: "there", GONE: "gone" } as const
export type Unflushed = (typeof Unflushed)[keyof typeof Unflushed]

/** Its device can fail in a flush. */
export class FailingFile extends MemoryFile {
  private failure: { left: number; readonly kept: Unflushed } | undefined
  /** After so many `more` flushes one fails, and `kept` is what whoever opens the file later finds. */
  failSoon(kept: Unflushed, more = 0): void {
    this.failure = { left: more, kept }
  }
  /** It doesn't fail any more. */
  works(): void {
    this.failure = undefined
  }
  override flush(): void {
    const { failure } = this
    if (!failure || failure.left-- > 0) return super.flush()
    this.failure = undefined
    if (failure.kept === Unflushed.GONE) this.goBack()
    throw new DOMException("the device fails", "UnknownError")
  }
  /** Everything is as the last flush has left it. */
  private goBack(): void {
    const before = this.crashed(() => false, false)
    this.truncate(0)
    super.write(before.bytesAt(0, before.getSize()), { at: 0 })
    super.flush()
  }
}
