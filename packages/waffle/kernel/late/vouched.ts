/**
 * The programs from outside that the page vouches for, because it has the receipt of the build that prepared them. A Worker
 * knows one by its bytes and never by its file, which other programs can write to.
 *
 * All Workers map this one table. Once a program is in it, whoever sees its file afterwards finds it here too. A message could
 * still be on its way to a Worker that computes.
 */
import { MAX_PROGRAMS, NONE, SOURCE_WORDS } from "../core.ts"
import { changeOrLook } from "../events/page-waits.ts"
import { isSameSource, sourceOf } from "./source.ts"

/** Stands for every program that has no number of its own, where the tables want one: any Worker can start a thread of such a program. */
export const FOREIGN = MAX_PROGRAMS - 1

const COUNT = 0
const LOOKING = 1
const ROWS = 2
/** Whether the page still asks the browser which programs earlier pages have vouched for. */
const Looking = { OVER: 0, ON: 1 } as const
/** Some browsers lose a wake-up now and then. */
const LOOK_MS = 50
/** What a row has: the size of the program, and what stands for its bytes. */
const SIZE = 0
const SOURCE = 1
const ROW_WORDS = SOURCE + SOURCE_WORDS

export const makeVouched = (): SharedArrayBuffer =>
  new SharedArrayBuffer((ROWS + FOREIGN * ROW_WORDS) * Int32Array.BYTES_PER_ELEMENT)

/** Each program has a number, as those of the system image do, and keeps it. Workers tell each other of compiled programs by it. */
export class Vouched {
  private readonly words: Int32Array
  /** `first` is the first number that the system image does not use. */
  constructor(
    buffer: SharedArrayBuffer,
    private readonly first: number,
  ) {
    this.words = new Int32Array(buffer)
  }
  /** Only the page does this, and before it puts the bytes into a file. Answers the program's number, or `NONE` when none is left. */
  add(source: Int32Array, size: number): number {
    const { words, count } = this
    const known = this.find(source, size)
    if (known !== NONE) return known
    if (this.first + count === FOREIGN) return NONE
    const at = rowAt(count)
    words[at + SIZE] = size
    words.set(source, at + SOURCE)
    // Whoever sees the new count sees the row.
    Atomics.store(words, COUNT, count + 1)
    return this.first + count
  }
  /** How many there are. It only grows, so a Worker need not look for a stranger again before it has. */
  get count(): number {
    return Atomics.load(this.words, COUNT)
  }
  /** Whether more may come in a moment. The page ends that soon, whatever happens. */
  get isLooking(): boolean {
    return Atomics.load(this.words, LOOKING) === Looking.ON
  }
  set isLooking(is: boolean) {
    Atomics.store(this.words, LOOKING, is ? Looking.ON : Looking.OVER)
    Atomics.notify(this.words, LOOKING)
  }
  /** The number of the program that has exactly these bytes, or `NONE`. Only a stranger waits for what the page still looks for. */
  async numberOf(bytes: Uint8Array): Promise<number> {
    // Before the look, or what comes meanwhile would be missed.
    const { isLooking } = this
    const number = await this.lookFor(bytes)
    if (number !== NONE || !isLooking) return number
    while (this.isLooking) await changeOrLook(this.words, LOOKING, Looking.ON, LOOK_MS)
    return this.lookFor(bytes)
  }
  /** Hashing takes a while, and most bytes show by their number that they are none. */
  private async lookFor(bytes: Uint8Array): Promise<number> {
    const isPossible = this.rows.some((at) => this.words[at + SIZE] === bytes.length)
    return isPossible ? this.find(await sourceOf(bytes), bytes.length) : NONE
  }
  private find(source: Int32Array, size: number): number {
    const { words } = this
    const index = this.rows.findIndex(
      (at) =>
        words[at + SIZE] === size &&
        isSameSource(source, words.subarray(at + SOURCE, at + ROW_WORDS)),
    )
    return index < 0 ? NONE : this.first + index
  }
  private get rows(): readonly number[] {
    return Array.from({ length: this.count }, (_, index) => rowAt(index))
  }
}
const rowAt = (index: number): number => ROWS + index * ROW_WORDS
