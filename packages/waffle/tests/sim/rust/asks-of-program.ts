import { Errno } from "../../../kernel/tables/files.ts"
import { Head, LoadField, LoadState } from "../../../kernel/tables/store.ts"
import type { Tables } from "../disk/calls.ts"

/**
 * A program in a thread of its own counts how often its call has asked, and hears where it waits why something can't be brought. Only
 * the page's count is in the tables. Here the calls of such a program begin anew each time, so this does both in its place. The core
 * gets the count with each question, and `hear` does what `is_brought` in `needs.rs` does.
 */
export class AsksOfProgram {
  count = 0
  private isDue = false
  /** An ended program had this row before, and has asked something that is not answered yet. */
  isOfAnother = false
  private readonly words: Int32Array
  constructor(
    { memory, at }: Tables,
    /** The row in which the program asks. */
    private readonly question: number,
  ) {
    this.words = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  }
  /** The core has put its question, unless another one is still in that row. */
  asked(): void {
    this.isDue = !this.isOfAnother
  }
  /** Its call is over, and the question that it has put is still there. */
  get isLeftOpen(): boolean {
    return this.isIn(LoadState.ASKED) && !this.isOfAnother
  }
  /** Before each try of a call: what the disk Worker has said to its last question, once. 0 or -errno. */
  hear(): number {
    const { isDue } = this
    this.isDue = false
    this.isOfAnother = this.isIn(LoadState.ASKED)
    if (!isDue || !this.isIn(LoadState.DONE)) return 0
    const errno = this.word(LoadField.ERRNO)
    // Rows full of changes that the disk doesn't take are no lack of memory.
    const full = Atomics.load(this.words, Head.FULL)
    return errno === -Errno.NOMEM && full !== 0 ? -full : errno
  }
  over(): void {
    this.count = 0
    this.isDue = false
  }
  private isIn(state: LoadState): boolean {
    return this.word(LoadField.STATE) === state
  }
  private word(field: LoadField): number {
    return Atomics.load(this.words, this.question + field)
  }
}
