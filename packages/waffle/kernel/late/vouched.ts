/**
 * The programs from outside that the page vouches for, because it has the receipt of the build that prepared them, or because an
 * earlier page had it. A Worker knows one by its bytes and never by its file, which other programs can write to.
 *
 * All Workers map this one table. Once a program is in it, whoever sees its file afterwards finds it here too. A message could
 * still be on its way to a Worker that computes.
 */
import { MAX_PROGRAMS, NONE } from "../tables/layout.ts"
import { SOURCE_WORDS } from "../tables/files.ts"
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
/** What a row has: whose it is, the size of the program, and what stands for its bytes. */
const OWNER = 0
const SIZE = 1
const SOURCE = 2
const ROW_WORDS = SOURCE + SOURCE_WORDS

/**
 * A kept row always means the same program. It can gain a compiled module. A spare one is that of a program which only an
 * earlier page has vouched for, and which nobody has looked for yet. When no row is left, the page changes a spare one into that
 * of a program of its own. No row becomes spare again.
 */
const Owner = { KEPT: 0, SPARE: 1, CHANGING: 2, COMPILED: 3 } as const

export const makeVouched = (): SharedArrayBuffer =>
  new SharedArrayBuffer((ROWS + FOREIGN * ROW_WORDS) * Int32Array.BYTES_PER_ELEMENT)

/** Each program has a number, as those of the system image do, and keeps it. Workers tell each other of compiled programs by it. */
export class Vouched {
  private readonly words: Int32Array
  /** How many rows it can have. */
  private readonly room: number
  /** `first` is the first number that the system image does not use. */
  constructor(
    buffer: SharedArrayBuffer,
    private readonly first: number,
  ) {
    this.words = new Int32Array(buffer)
    this.room = FOREIGN - first
  }
  /** Only the page does this, and before it puts the bytes into a file. Answers the program's number, or `NONE` when none is left. */
  add(source: Int32Array, size: number): number {
    const known = this.find(source, size)
    if (known !== NONE) return known
    const index = this.count < this.room ? this.count : this.takeSpare()
    if (index < 0) return NONE
    this.write(index, source, size, Owner.KEPT)
    return this.first + index
  }
  /** The page already holds the module and has sent it to every Worker. Only a kept number can reach here. */
  compiled(number: number): void {
    Atomics.store(this.words, rowAt(number - this.first) + OWNER, Owner.COMPILED)
  }
  hasModule(number: number): boolean {
    return (
      number >= this.first &&
      number < FOREIGN &&
      Atomics.load(this.words, rowAt(number - this.first) + OWNER) === Owner.COMPILED
    )
  }
  /** A receipt alone gives a number too, but cannot start a pending file. */
  compiledAt(source: Int32Array, size: number): number {
    const end = this.first + Math.min(this.count, this.room)
    for (let id = this.first; id < end; id++)
      if (this.hasModule(id) && this.isAt(rowAt(id - this.first), source, size)) return id
    return NONE
  }
  /** The same for a program that an earlier page has vouched for. It gets nothing that a program of this page needs, now or later. */
  addSpare(source: Int32Array, size: number): void {
    if (this.count >= this.room || this.rows.some((at) => this.isAt(at, source, size))) return
    this.write(this.count, source, size, Owner.SPARE)
  }
  /** The last one, because those that matter most came first. From here on no Worker finds what was in it. */
  private takeSpare(): number {
    return this.rows.findLastIndex((at) => this.change(at, Owner.CHANGING) === Owner.SPARE)
  }
  /** Changes a spare row, and answers what it was. */
  private change(at: number, owner: number): number {
    return Atomics.compareExchange(this.words, at + OWNER, Owner.SPARE, owner)
  }
  private write(index: number, source: Int32Array, size: number, owner: number): void {
    const { words } = this
    const at = rowAt(index)
    words[at + SIZE] = size
    words.set(source, at + SOURCE)
    // Whoever sees the owner, or the new count, sees the rest of the row.
    Atomics.store(words, at + OWNER, owner)
    Atomics.store(words, COUNT, this.count + 1)
  }
  /** How many were added. It only grows, so a Worker need not look for a stranger again before it has. */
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
  /** From then on the number is that of this program for good. */
  private find(source: Int32Array, size: number): number {
    const index = this.rows.findIndex((at) => this.keep(at, source, size))
    return index < 0 ? NONE : this.first + index
  }
  /** Keeps the row if it is that of this program, and answers whether it is. */
  private keep(at: number, source: Int32Array, size: number): boolean {
    // Before the bytes, which can change as long as the row is not kept.
    const owner = Atomics.load(this.words, at + OWNER)
    if (owner === Owner.CHANGING || !this.isAt(at, source, size)) return false
    if (owner !== Owner.SPARE || this.change(at, Owner.KEPT) === Owner.SPARE) return true
    // Meanwhile another Worker has kept it, or the page has taken it.
    return this.keep(at, source, size)
  }
  private isAt(at: number, source: Int32Array, size: number): boolean {
    const { words } = this
    return (
      words[at + SIZE] === size && isSameSource(source, words.subarray(at + SOURCE, at + ROW_WORDS))
    )
  }
  private get rows(): readonly number[] {
    return Array.from({ length: Math.min(this.count, this.room) }, (_, index) => rowAt(index))
  }
}
const rowAt = (index: number): number => ROWS + index * ROW_WORDS
