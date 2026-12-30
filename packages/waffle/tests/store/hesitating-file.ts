import { PAGE } from "../../kernel/tables/store.ts"
import { LoopFile } from "./disk-day.ts"
import { SECTOR } from "./memory-file.ts"

/** What becomes of a write. Both throw. */
export const Write = { REFUSED: "is refused", LATE: "arrives all the same" } as const
export type Write = (typeof Write)[keyof typeof Write]

/** The device gives one root record only from some look on. */
export class HesitatingFile extends LoopFile {
  place = -1
  givenAt = Infinity
  looks = 0
  /** What becomes of the next writes to that place. */
  writes: Write[] = []
  override read(into: Uint8Array, options: { at: number }): number {
    const isIt = options.at === this.place * PAGE && into.length < SECTOR
    if (isIt && ++this.looks < this.givenAt)
      throw new DOMException("the device fails", "UnknownError")
    return super.read(into, options)
  }
  override write(from: Uint8Array, options: { at: number }): number {
    const fate = options.at === this.place * PAGE ? this.writes.shift() : undefined
    if (fate === Write.REFUSED) throw new DOMException("the device fails", "UnknownError")
    const written = super.write(from, options)
    if (fate === Write.LATE) throw new DOMException("the device fails", "UnknownError")
    return written
  }
}
