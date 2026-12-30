import { PAGE } from "../../kernel/tables/store.ts"
import { Recorder } from "./recorder.ts"

const fails = (): never => {
  throw new DOMException("the device fails", "UnknownError")
}
/** The device doesn't give some blocks, for so many looks of a start or for so many reads. Whoever writes all of one makes it whole. */
export class UnreadFile extends Recorder {
  readonly unread = new Map<number, number>()
  /** They count reads, and not looks. */
  isByReads = false
  look = 1
  /** How often somebody wanted one of them. */
  refused = 0

  private refuses(block: number): boolean {
    const left = this.unread.get(block)
    if (left === undefined) return false
    if (!this.isByReads) return this.look <= left
    this.unread.set(block, left - 1)
    return left > 0
  }
  /** Each of them counts this read, also behind the first one that is refused. */
  private isRefused(at: number, length: number): boolean {
    let isOne = false
    for (let block = Math.floor(at / PAGE); block * PAGE < at + length; block++)
      if (this.refuses(block)) isOne = true
    if (isOne) this.refused++
    return isOne
  }
  override read(into: Uint8Array, options: { at: number }): number {
    return this.isRefused(options.at, into.length) ? fails() : super.read(into, options)
  }
  /** A disk puts a block that is written anew somewhere else. For a part of it a system first has to read the rest. */
  override write(from: Uint8Array, options: { at: number }): number {
    const [start, end] = [options.at / PAGE, (options.at + from.length) / PAGE]
    const touched = Array.from(this.unread.keys()).filter((one) => one < end && one + 1 > start)
    for (const block of touched) {
      if (start <= block && end >= block + 1) this.unread.delete(block)
      else if (this.isRefused(block * PAGE, PAGE)) return fails()
    }
    return super.write(from, options)
  }
}
