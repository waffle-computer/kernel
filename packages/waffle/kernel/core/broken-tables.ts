/**
 * The end of a system whose tables contradict each other. The core in Rust notes the first place where it finds that and traps,
 * see `broken` in `crates/kernel/ground/src/lib.rs`. A program's own trap and a full stack note nothing.
 *
 * Nobody can say then what else is wrong, and the lock may stay with a Worker that can't go on. So nothing here takes the lock or
 * looks at any other row: whoever finds the note says that the system is over, wakes the page, and leaves. The page ends all
 * Workers, and saves nothing more.
 */
import { Over } from "../core-ts/combined/kernel/first.ts"
import { G } from "../core-ts/combined/kernel/layout.ts"
import { BrokenWord } from "./shared-numbers.ts"

/** The page has told the app of it. So whoever finds it while nobody waits for an answer says nothing. */
export class BrokenTable extends Error {}

/** Lets nothing else through, for work that nobody waits for. */
export function unlessTold(error: unknown): void {
  if (!(error instanceof BrokenTable)) throw error
}

export class BrokenTables {
  /** What this thread has found. Each later call throws the same one. */
  error: Error | undefined
  /** Only the page has something to do then. */
  onFound: ((error: Error) => void) | undefined

  constructor(
    private readonly words: Int32Array,
    /** A Worker leaves with it, as when it was told to stop. The page says what is wrong. `row` is 0 when it is no row's fault. */
    public errorOf: (place: number, row: number) => Error,
  ) {}

  /** Looks at one word, so it can be asked at any time. */
  found(): Error | undefined {
    if (this.error) return this.error
    const reason = Atomics.load(this.words, G.Broken)
    if (reason === BrokenWord.NONE) return undefined
    const error = this.errorOf(reason & BrokenWord.PLACE_MASK, reason >>> BrokenWord.PLACE_BITS)
    // Before anybody hears of it, because they may ask again.
    this.error = error
    this.endSystem()
    this.onFound?.(error)
    return error
  }
  mustBeWhole(): void {
    const error = this.found()
    if (error) throw error
  }
  private endSystem(): void {
    const { words } = this
    Atomics.compareExchange(words, G.Over, Over.NO, Over.STOPPED)
    // Who waits for the end of the system, and the page, which starts and ends Workers.
    for (const word of [G.OverWake, G.Demand]) {
      Atomics.add(words, word, 1)
      Atomics.notify(words, word)
    }
  }
}
