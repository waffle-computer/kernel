/** Somebody in a test who keeps the lock of the kernel's tables. It only writes the lock's word, so it is the same whatever the kernel is written in. */
import {
  Head,
  IS_RETIRED,
  LOCK_NUMBER,
  LOCK_OWNER,
  LOCK_WAITERS,
  ownerWord,
} from "../../kernel/tables/store.ts"

export interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: { readonly base: number; readonly undo: number }
}
/** Longer than the longest pause between two looks of somebody who waits. */
const LOOK_MS = 200
/** Which word it was, and what it said. */
const UNDO_WORDS = 2

const wordsOf = ({ memory, at }: Tables): Int32Array =>
  new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
/** The number in the lock of whoever has it, one more than that of the Worker, or 0. */
export const holderOf = (tables: Tables): number =>
  Atomics.load(wordsOf(tables), Head.LOCK) & LOCK_NUMBER

export class LockKeeper {
  private readonly words: Int32Array
  /** What stands in the lock while this one has it, or 0. */
  private mine = 0
  /** `worker` is a number that nobody else uses at the time. */
  constructor(
    private readonly tables: Tables,
    private readonly worker: number,
  ) {
    this.words = wordsOf(tables)
  }
  /** False when somebody has the lock, or when this Worker was told to stop: whoever waits could take it away then. */
  tryTake(): boolean {
    const life = Atomics.load(this.words, Head.RETIRED + this.worker + 1)
    return (life & IS_RETIRED) === 0 && this.win(life)
  }
  /** Whether it has the lock now. A Worker that was told to stop may still win it, and is cut off before it looks. */
  winOnceMore(): boolean {
    return this.win(Atomics.load(this.words, Head.RETIRED + this.worker + 1))
  }
  private win(life: number): boolean {
    const mine = ownerWord(this.worker + 1, life)
    if (Atomics.compareExchange(this.words, Head.LOCK, 0, mine) !== 0) return false
    this.mine = mine
    return true
  }
  /** For a test that knows that the lock is free. */
  take(): void {
    if (this.tryTake()) return
    throw new Error(`the lock can't be kept: ${Atomics.load(this.words, Head.LOCK)} is in its word`)
  }
  drop(): void {
    const seen = Atomics.exchange(this.words, Head.LOCK, 0)
    if ((seen & LOCK_WAITERS) !== 0) Atomics.notify(this.words, Head.LOCK, 1)
    if (this.mine === 0 || (seen & LOCK_OWNER) !== this.mine)
      throw new Error(`the lock was not with the one who kept it: ${seen} was in its word`)
    this.mine = 0
  }
  /**
   * Changes a word of the memory, as a Worker does under the lock that is cut off before its change is done. It writes down what was
   * there. Whoever takes the lock from this one puts that back.
   */
  cutOff(place: number, value: number): void {
    const { words, tables } = this
    const all = new Int32Array(tables.memory)
    const entry = tables.at.undo + UNDO_WORDS * words[Head.UNDO]!
    words[entry] = place
    words[entry + 1] = all[place]!
    words[Head.UNDO]!++
    all[place] = value
  }
  /** Whoever asks for the lock leaves a mark in its word. */
  async isAskedFor(): Promise<boolean> {
    Atomics.and(this.words, Head.LOCK, ~LOCK_WAITERS)
    await Bun.sleep(LOOK_MS)
    return this.isMarked
  }
  /** Somebody has asked for the lock since it was taken. */
  get isMarked(): boolean {
    return (Atomics.load(this.words, Head.LOCK) & LOCK_WAITERS) !== 0
  }
}
